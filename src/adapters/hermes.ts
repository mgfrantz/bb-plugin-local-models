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

function extractHermesBaseUrl(providerObj: Record<string, unknown>): string | undefined {
  const candidate = providerObj.api ?? providerObj.base_url ?? providerObj.baseUrl;
  return typeof candidate === "string" ? candidate : undefined;
}

function findMatchingProviderKey(
  providers: Record<string, unknown>,
  endpoint: EndpointConfig,
): string | undefined {
  for (const [key, value] of Object.entries(providers)) {
    if (!isPlainObject(value)) continue;
    if (urlsMatch(extractHermesBaseUrl(value), endpoint.baseUrl)) {
      return key;
    }
  }
  return undefined;
}

function readProviderModels(
  providerKey: string,
  providerObj: Record<string, unknown>,
): ConfiguredModelSummary[] {
  const baseUrl = extractHermesBaseUrl(providerObj);
  const modelsNode = providerObj.models;
  if (!isPlainObject(modelsNode)) return [];

  const result: ConfiguredModelSummary[] = [];
  for (const [modelId, rawModel] of Object.entries(modelsNode)) {
    const modelObj = isPlainObject(rawModel) ? rawModel : {};
    result.push({
      id: modelId,
      name: typeof modelObj.name === "string" ? modelObj.name : undefined,
      contextWindow: readOptionalNumber(modelObj.context_length),
      maxTokens: readOptionalNumber(modelObj.max_tokens),
      providerKey,
      baseUrl,
    });
  }
  return result;
}

/**
 * Hermes references providers in `model.provider` as `<scheme>:<key>` (for
 * example `custom:vllm`). When sync renames the matched provider key, rewrite
 * that reference so the active model selection keeps pointing at the same
 * provider.
 */
function remapModelProviderReference(
  value: unknown,
  fromKey: string,
  toKey: string,
): unknown {
  if (typeof value !== "string") return value;
  if (value === fromKey) return toKey;
  if (value.endsWith(`:${fromKey}`)) {
    // Strip the matched key together with its separating colon, then append
    // the new key: `custom:vllm` -> `custom:local-inference`.
    return `${value.slice(0, value.length - fromKey.length - 1)}:${toKey}`;
  }
  return value;
}

export const hermesAdapter: AgentConfigAdapter = {
  id: "hermes",
  name: "Hermes",
  description: "Syncs OpenAI-compatible local models in ~/.hermes/config.yaml.",

  defaultConfigPath() {
    return join(homedir(), ".hermes", "config.yaml");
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
          error: "config.yaml root must be a YAML mapping",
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
          throw new Error("config.yaml root must be a YAML mapping");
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
      if (isPlainObject(root.model)) {
        const modelNode: Record<string, unknown> = { ...root.model };
        modelNode.provider = remapModelProviderReference(
          modelNode.provider,
          matchedKey,
          providerKey,
        );
        root.model = modelNode;
      }
    }

    const existingModelsNode = isPlainObject(existingProvider.models)
      ? existingProvider.models
      : {};

    const hermesModels: Record<string, unknown> = {};
    for (const model of models) {
      hermesModels[model.id] = isPlainObject(existingModelsNode[model.id])
        ? existingModelsNode[model.id]
        : {};
    }

    providers[providerKey] = {
      ...existingProvider,
      name:
        typeof existingProvider.name === "string"
          ? existingProvider.name
          : (endpoint.name || "Local Inference"),
      api: canonicalConfigBaseUrl(endpoint.baseUrl),
      models: hermesModels,
    };

    // Hermes' active selection lives in `model`. Replacing the provider's
    // model list can leave `model.default` naming a model that no longer
    // exists (and `model.context_length` sized for the old server), which
    // makes Hermes fail to start a chat. Retarget the selection to a synced
    // model only when the old default has actually gone away.
    if (isPlainObject(root.model)) {
      const modelNode: Record<string, unknown> = { ...root.model };
      const currentDefault =
        typeof modelNode.default === "string" ? modelNode.default : undefined;
      if (currentDefault === undefined || !(currentDefault in hermesModels)) {
        const fallback = models[0];
        modelNode.default = fallback.id;
        modelNode.context_length = fallback.contextWindow;
        if ("base_url" in modelNode) {
          modelNode.base_url = canonicalConfigBaseUrl(endpoint.baseUrl);
        }
        if ("max_tokens" in modelNode) {
          modelNode.max_tokens = fallback.maxTokens;
        }
      }
      root.model = modelNode;
    }

    root.providers = providers;
    const serialized = stringifyYaml(root, { indent: 2 });
    await writeFileAtomic(resolvedPath, serialized);

    return {
      providerKey,
      writtenModels: models.map((m) => m.id),
    };
  },
};
