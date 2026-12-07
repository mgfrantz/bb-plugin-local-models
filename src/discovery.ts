import type {
  DiscoveredModel,
  EndpointConfig,
  EndpointStatus,
  ModelDefaults,
} from "./contract.js";
import { buildModelsProbeUrl, canonicalConfigBaseUrl } from "./url.js";

interface RawOpenAiModel {
  id?: unknown;
  owned_by?: unknown;
  max_model_len?: unknown;
  context_length?: unknown;
  context_window?: unknown;
  max_context_length?: unknown;
  meta?: {
    n_ctx_train?: unknown;
    n_ctx?: unknown;
  };
}

interface RawModelsPayload {
  data?: unknown;
  models?: unknown;
}

/**
 * Turn a raw model ID like `Qwen/Qwen4-35B-A3B` into a readable display name
 * like `Qwen4-35B-A3B (local)`.
 */
export function formatDisplayName(modelId: string): string {
  const lastSegment = modelId.includes("/")
    ? modelId.slice(modelId.lastIndexOf("/") + 1)
    : modelId;
  const cleaned = lastSegment.trim() || modelId.trim();
  return cleaned.endsWith("(local)") ? cleaned : `${cleaned} (local)`;
}

function readPositiveInt(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return Math.floor(value);
  }
  return undefined;
}

function extractContextWindow(raw: RawOpenAiModel): number | undefined {
  return (
    readPositiveInt(raw.max_model_len) ??
    readPositiveInt(raw.context_length) ??
    readPositiveInt(raw.context_window) ??
    readPositiveInt(raw.max_context_length) ??
    readPositiveInt(raw.meta?.n_ctx) ??
    readPositiveInt(raw.meta?.n_ctx_train)
  );
}

export function parseDiscoveredModels(
  payload: unknown,
  endpoint: EndpointConfig,
  defaults: ModelDefaults,
): DiscoveredModel[] {
  const body = (payload ?? {}) as RawModelsPayload;
  const rawList = Array.isArray(body.data)
    ? body.data
    : Array.isArray(body.models)
      ? body.models
      : [];

  const baseUrl = canonicalConfigBaseUrl(endpoint.baseUrl);
  const models: DiscoveredModel[] = [];
  const seen = new Set<string>();

  for (const item of rawList) {
    if (!item || typeof item !== "object") continue;
    const raw = item as RawOpenAiModel;
    if (typeof raw.id !== "string" || raw.id.trim() === "") continue;
    const id = raw.id.trim();
    if (seen.has(id)) continue;
    seen.add(id);

    const apiContext = extractContextWindow(raw);
    const contextWindow = apiContext ?? defaults.defaultContextWindow;
    const maxTokens = Math.min(
      defaults.defaultMaxTokens,
      Math.max(1024, Math.floor(contextWindow / 2)),
    );

    models.push({
      id,
      displayName: formatDisplayName(id),
      endpointId: endpoint.id,
      endpointName: endpoint.name,
      baseUrl,
      ownedBy:
        typeof raw.owned_by === "string" && raw.owned_by.trim() !== ""
          ? raw.owned_by.trim()
          : undefined,
      contextWindow,
      maxTokens,
      reasoning: defaults.reasoning,
      input: [...defaults.input],
      tools: defaults.tools,
      contextFromApi: apiContext !== undefined,
    });
  }

  return models;
}

export interface ProbeOptions {
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export async function probeEndpoint(
  endpoint: EndpointConfig,
  defaults: ModelDefaults,
  options: ProbeOptions = {},
): Promise<EndpointStatus> {
  if (!endpoint.enabled) {
    return {
      endpoint,
      online: false,
      error: "Disabled",
      models: [],
    };
  }

  const timeoutMs = options.timeoutMs ?? 3000;
  const fetchImpl = options.fetchImpl ?? fetch;
  const probeUrl = buildModelsProbeUrl(endpoint.baseUrl);
  const headers: Record<string, string> = {
    Accept: "application/json",
  };
  if (endpoint.apiKey && endpoint.apiKey.trim() !== "") {
    headers.Authorization = `Bearer ${endpoint.apiKey.trim()}`;
  }

  const startedAt = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetchImpl(probeUrl, {
      method: "GET",
      headers,
      signal: controller.signal,
    });
    const latencyMs = Date.now() - startedAt;

    if (!response.ok) {
      return {
        endpoint,
        online: false,
        latencyMs,
        error: `HTTP ${response.status} ${response.statusText}`.trim(),
        models: [],
      };
    }

    const payload: unknown = await response.json();
    const models = parseDiscoveredModels(payload, endpoint, defaults);
    return {
      endpoint,
      online: true,
      latencyMs,
      models,
    };
  } catch (cause) {
    const latencyMs = Date.now() - startedAt;
    const message =
      cause instanceof Error
        ? cause.name === "AbortError"
          ? `Timed out after ${timeoutMs}ms`
          : cause.message
        : String(cause);
    return {
      endpoint,
      online: false,
      latencyMs,
      error: message,
      models: [],
    };
  } finally {
    clearTimeout(timer);
  }
}
