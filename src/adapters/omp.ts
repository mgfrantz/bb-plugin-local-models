import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import type {
  ConfiguredModelSummary,
  DiscoveredModel,
  EndpointConfig,
} from "../contract.js";
import { canonicalConfigBaseUrl, urlsMatch } from "../url.js";
import {
  expandHomePath,
  isNotFoundError,
  isPlainObject,
  readOptionalNumber,
  writeFileAtomic,
  type AdapterEndpointRead,
  type AdapterReadResult,
  type AdapterWriteResult,
  type AgentConfigAdapter,
} from "./types.js";

function extractOmpBaseUrl(providerObj: Record<string, unknown>): string | undefined {
  const candidate = providerObj.baseUrl ?? providerObj.baseURL;
  return typeof candidate === "string" ? candidate : undefined;
}

function findMatchingProviderKey(
  providers: Record<string, unknown>,
  endpoint: EndpointConfig,
): string | undefined {
  for (const [key, value] of Object.entries(providers)) {
    if (!isPlainObject(value)) continue;
    if (urlsMatch(extractOmpBaseUrl(value), endpoint.baseUrl)) {
      return key;
    }
  }
  return undefined;
}

function readProviderModels(
  providerKey: string,
  providerObj: Record<string, unknown>,
): ConfiguredModelSummary[] {
  const baseUrl = extractOmpBaseUrl(providerObj);
  if (!Array.isArray(providerObj.models)) return [];

  const result: ConfiguredModelSummary[] = [];
  for (const entry of providerObj.models) {
    if (!isPlainObject(entry) || typeof entry.id !== "string") continue;
    result.push({
      id: entry.id,
      name: typeof entry.name === "string" ? entry.name : undefined,
      contextWindow: readOptionalNumber(entry.contextWindow),
      maxTokens: readOptionalNumber(entry.maxTokens),
      providerKey,
      baseUrl,
    });
  }
  return result;
}

export const ompAdapter: AgentConfigAdapter = {
  id: "omp",
  name: "OMP",
  description: "Syncs OpenAI-compatible local models in ~/.omp/agent/models.yml.",

  defaultConfigPath() {
    return join(homedir(), ".omp", "agent", "models.yml");
  },

  async readState(
    configPath: string,
    endpoints: EndpointConfig[],
  ): Promise<AdapterReadResult> {
    const resolvedPath = expandHomePath(configPath);
    const byEndpoint = new Map<string, AdapterEndpointRead>();

    let parsed: Record<string, unknown>;
    try {
      const raw = await readFile(resolvedPath, "utf8");
      const doc: unknown = parseYaml(raw);
      if (doc === null || doc === undefined) {
        parsed = {};
      } else if (!isPlainObject(doc)) {
        return {
          exists: true,
          error: "models.yml root must be a YAML mapping",
          byEndpoint,
        };
      } else {
        parsed = doc;
      }
    } catch (error) {
      if (isNotFoundError(error)) {
        for (const endpoint of endpoints) {
          byEndpoint.set(endpoint.id, {
            endpointId: endpoint.id,
            effectiveProviderKey: endpoint.defaultProviderKey || "local",
            configuredModels: [],
          });
        }
        return { exists: false, byEndpoint };
      }
      return {
        exists: true,
        error: error instanceof Error ? error.message : String(error),
        byEndpoint,
      };
    }

    const providers = isPlainObject(parsed.providers) ? parsed.providers : {};

    for (const endpoint of endpoints) {
      const matchedKey = findMatchingProviderKey(providers, endpoint);
      const effectiveKey = endpoint.defaultProviderKey || "local-inference";
      const providerNode = matchedKey ? providers[matchedKey] : undefined;
      const configuredModels = isPlainObject(providerNode)
        ? readProviderModels(matchedKey!, providerNode)
        : [];

      byEndpoint.set(endpoint.id, {
        endpointId: endpoint.id,
        matchedProviderKey: matchedKey,
        effectiveProviderKey: effectiveKey,
        configuredModels,
      });
    }

    return { exists: true, byEndpoint };
  },

  async applyModels(
    configPath: string,
    endpoint: EndpointConfig,
    models: DiscoveredModel[],
  ): Promise<AdapterWriteResult> {
    const resolvedPath = expandHomePath(configPath);
    let root: Record<string, unknown> = {};

    try {
      const raw = await readFile(resolvedPath, "utf8");
      const parsed: unknown = parseYaml(raw);
      if (parsed !== null && parsed !== undefined) {
        if (!isPlainObject(parsed)) {
          throw new Error("models.yml root must be a YAML mapping");
        }
        root = parsed;
      }
    } catch (error) {
      if (!isNotFoundError(error)) {
        throw error;
      }
    }

    const providers: Record<string, unknown> = isPlainObject(root.providers)
      ? { ...root.providers }
      : {};

    const matchedKey = findMatchingProviderKey(providers, endpoint);
    const providerKey = endpoint.defaultProviderKey || "local-inference";
    const sourceNode =
      (matchedKey ? providers[matchedKey] : undefined) ?? providers[providerKey];
    const existingProvider = isPlainObject(sourceNode)
      ? { ...(sourceNode as Record<string, unknown>) }
      : {};

    if (matchedKey && matchedKey !== providerKey) {
      delete providers[matchedKey];
    }

    const ompModels = models.map((model) => ({
      id: model.id,
      name: model.displayName,
      reasoning: model.reasoning,
      input: [...model.input],
      contextWindow: model.contextWindow,
      maxTokens: model.maxTokens,
    }));

    providers[providerKey] = {
      ...existingProvider,
      baseUrl: canonicalConfigBaseUrl(endpoint.baseUrl),
      api:
        typeof existingProvider.api === "string"
          ? existingProvider.api
          : "openai-completions",
      auth:
        typeof existingProvider.auth === "string"
          ? existingProvider.auth
          : "none",
      models: ompModels,
    };

    root.providers = providers;
    const serialized = stringifyYaml(root, { indent: 2 });
    await writeFileAtomic(resolvedPath, serialized);

    return {
      providerKey,
      writtenModels: models.map((m) => m.id),
    };
  },
};
