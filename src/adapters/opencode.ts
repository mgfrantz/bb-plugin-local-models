import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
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

function extractOpenCodeBaseUrl(providerObj: Record<string, unknown>): string | undefined {
  const settings = isPlainObject(providerObj.settings) ? providerObj.settings : undefined;
  const options = isPlainObject(providerObj.options) ? providerObj.options : undefined;
  const candidate =
    settings?.baseURL ??
    settings?.baseUrl ??
    options?.baseURL ??
    options?.baseUrl ??
    providerObj.baseURL ??
    providerObj.baseUrl;
  return typeof candidate === "string" ? candidate : undefined;
}

function findMatchingProviderKey(
  providers: Record<string, unknown>,
  endpoint: EndpointConfig,
): string | undefined {
  for (const [key, value] of Object.entries(providers)) {
    if (!isPlainObject(value)) continue;
    const baseUrl = extractOpenCodeBaseUrl(value);
    if (urlsMatch(baseUrl, endpoint.baseUrl)) {
      return key;
    }
  }
  return undefined;
}

function readProviderModels(
  providerKey: string,
  providerObj: Record<string, unknown>,
): ConfiguredModelSummary[] {
  const baseUrl = extractOpenCodeBaseUrl(providerObj);
  const modelsNode = providerObj.models;
  if (!isPlainObject(modelsNode)) return [];

  const result: ConfiguredModelSummary[] = [];
  for (const [modelId, rawModel] of Object.entries(modelsNode)) {
    const modelObj = isPlainObject(rawModel) ? rawModel : {};
    const limit = isPlainObject(modelObj.limit) ? modelObj.limit : undefined;
    result.push({
      id: modelId,
      name: typeof modelObj.name === "string" ? modelObj.name : undefined,
      contextWindow: readOptionalNumber(limit?.context),
      maxTokens: readOptionalNumber(limit?.output),
      providerKey,
      baseUrl,
    });
  }
  return result;
}

export const opencodeAdapter: AgentConfigAdapter = {
  id: "opencode",
  name: "OpenCode",
  description: "Syncs OpenAI-compatible local models in ~/.config/opencode/opencode.json.",

  defaultConfigPath() {
    return join(homedir(), ".config", "opencode", "opencode.json");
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
      const json: unknown = JSON.parse(raw);
      if (!isPlainObject(json)) {
        return {
          exists: true,
          error: "opencode.json root must be a JSON object",
          byEndpoint,
        };
      }
      parsed = json;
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
      const effectiveKey = matchedKey ?? (endpoint.defaultProviderKey || "local");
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
    let root: Record<string, unknown> = {
      $schema: "https://opencode.ai/config.json",
    };

    try {
      const raw = await readFile(resolvedPath, "utf8");
      const parsed: unknown = JSON.parse(raw);
      if (!isPlainObject(parsed)) {
        throw new Error("opencode.json root must be a JSON object");
      }
      root = parsed;
    } catch (error) {
      if (!isNotFoundError(error)) {
        throw error;
      }
    }

    const providers: Record<string, unknown> = isPlainObject(root.providers)
      ? { ...root.providers }
      : {};

    const matchedKey = findMatchingProviderKey(providers, endpoint);
    const providerKey = matchedKey ?? (endpoint.defaultProviderKey || "local");
    const existingProvider = isPlainObject(providers[providerKey])
      ? { ...(providers[providerKey] as Record<string, unknown>) }
      : {};

    const existingSettings = isPlainObject(existingProvider.settings)
      ? { ...(existingProvider.settings as Record<string, unknown>) }
      : {};

    if (typeof existingSettings.baseURL !== "string" && typeof existingSettings.baseUrl !== "string") {
      existingSettings.baseURL = canonicalConfigBaseUrl(endpoint.baseUrl);
    }

    const modelsMap: Record<string, unknown> = {};
    for (const model of models) {
      modelsMap[model.id] = {
        name: model.displayName,
        capabilities: {
          tools: model.tools,
          input: [...model.input],
          output: ["text"],
        },
        limit: {
          context: model.contextWindow,
          output: model.maxTokens,
        },
      };
    }

    providers[providerKey] = {
      name:
        typeof existingProvider.name === "string"
          ? existingProvider.name
          : `${endpoint.name} (local)`,
      package:
        typeof existingProvider.package === "string"
          ? existingProvider.package
          : "@opencode/ai/providers/openai-compatible",
      ...existingProvider,
      settings: existingSettings,
      models: modelsMap,
    };

    root.providers = providers;
    await writeFileAtomic(resolvedPath, `${JSON.stringify(root, null, 2)}\n`);

    return {
      providerKey,
      writtenModels: models.map((m) => m.id),
    };
  },
};
