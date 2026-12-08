import type {
  DiscoveredModel,
  EndpointConfig,
  EndpointStatus,
  ModelDefaults,
} from "./contract.js";
import { buildLmStudioProbeUrl, buildModelsProbeUrl, canonicalConfigBaseUrl } from "./url.js";

interface RawOpenAiModel {
  id?: unknown;
  owned_by?: unknown;
  /**
   * SGLang (and newer vLLM) list LoRA adapters as their own ModelCard with
   * `parent` pointing at the base model. Such adapters must be requested as
   * `<parent>:<adapter>` (SGLang) — a bare adapter name silently runs the
   * base model there — so the discovered id becomes the colon form.
   */
  parent?: unknown;
  max_model_len?: unknown;
  context_length?: unknown;
  context_window?: unknown;
  max_context_length?: unknown;
  /** LM Studio native API: context actually configured for the loaded instance. */
  loaded_context_length?: unknown;
  /** LM Studio native API: "llm" | "embeddings" | ... */
  type?: unknown;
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

/**
 * Resolve the id a client should send in the `model` field for a discovered
 * model. LoRA adapters listed with a `parent` (SGLang multi-LoRA) must be
 * requested as `<parent>:<adapter>`; anything else is requested as-is.
 */
export function resolveRequestModelId(bareId: string, parent: unknown): string {
  if (typeof parent === "string" && parent.trim() !== "") {
    const parentId = parent.trim();
    // Some servers already advertise the colon form as the id; never
    // double-prefix (`base:adapter` must not become `base:base:adapter`).
    if (bareId === parentId || bareId.startsWith(`${parentId}:`)) {
      return bareId;
    }
    return `${parentId}:${bareId}`;
  }
  return bareId;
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
    readPositiveInt(raw.loaded_context_length) ??
    readPositiveInt(raw.max_context_length) ??
    readPositiveInt(raw.meta?.n_ctx) ??
    readPositiveInt(raw.meta?.n_ctx_train)
  );
}

function isEmbeddingEntry(raw: RawOpenAiModel): boolean {
  return raw.type === "embeddings";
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
    const requestId = resolveRequestModelId(id, raw.parent);

    models.push({
      id: requestId,
      displayName:
        requestId === id
          ? formatDisplayName(id)
          : `${id} (adapter)`,
      endpointId: endpoint.id,
      endpointName: endpoint.name,
      baseUrl,
      ownedBy:
        typeof raw.owned_by === "string" && raw.owned_by.trim() !== ""
          ? raw.owned_by.trim()
          : undefined,
      contextWindow,
      maxTokens: buildMaxTokens(contextWindow, defaults),
      reasoning: defaults.reasoning,
      input: [...defaults.input],
      tools: defaults.tools,
      contextFromApi: apiContext !== undefined,
    });
  }

  return models;
}

function buildMaxTokens(contextWindow: number, defaults: ModelDefaults): number {
  return Math.min(
    defaults.defaultMaxTokens,
    Math.max(1024, Math.floor(contextWindow / 2)),
  );
}

/**
 * Merge richer metadata from LM Studio's native `/api/v0/models` payload into
 * models discovered via the sparse OpenAI-compatible `/v1/models` endpoint.
 * Fills in missing context windows and drops embedding models, which are
 * useless to sync into agent configs. Returns the input array unchanged when
 * the native payload is not usable.
 */
export function enrichModelsFromNative(
  models: DiscoveredModel[],
  nativePayload: unknown,
  defaults: ModelDefaults,
): DiscoveredModel[] {
  const body = (nativePayload ?? {}) as RawModelsPayload;
  const rawList = Array.isArray(body.data)
    ? body.data
    : Array.isArray(body.models)
      ? body.models
      : [];
  if (rawList.length === 0) return models;

  const nativeById = new Map<string, RawOpenAiModel>();
  for (const item of rawList) {
    if (!item || typeof item !== "object") continue;
    const raw = item as RawOpenAiModel;
    if (typeof raw.id !== "string" || raw.id.trim() === "") continue;
    nativeById.set(raw.id.trim(), raw);
  }

  const enriched: DiscoveredModel[] = [];
  for (const model of models) {
    const native = nativeById.get(model.id);
    if (native && isEmbeddingEntry(native)) continue;

    if (model.contextFromApi || !native) {
      enriched.push(model);
      continue;
    }

    const nativeContext = extractContextWindow(native);
    if (nativeContext === undefined) {
      enriched.push(model);
      continue;
    }

    enriched.push({
      ...model,
      contextWindow: nativeContext,
      maxTokens: buildMaxTokens(nativeContext, defaults),
      contextFromApi: true,
    });
  }
  return enriched;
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

  try {
    const payload = await fetchJson(probeUrl, headers, timeoutMs, fetchImpl);
    if (payload === undefined) {
      return {
        endpoint,
        online: false,
        latencyMs: Date.now() - startedAt,
        error: "Endpoint returned invalid JSON",
        models: [],
      };
    }

    let models = parseDiscoveredModels(payload, endpoint, defaults);

    // LM Studio's OpenAI-compatible `/v1/models` entries carry no context
    // metadata; fall back to its native `/api/v0/models` endpoint, which
    // reports context lengths and flags embedding models. Other servers
    // simply 404 there and the fetch result is ignored.
    if (models.some((model) => !model.contextFromApi)) {
      try {
        const nativePayload = await fetchJson(
          buildLmStudioProbeUrl(endpoint.baseUrl),
          headers,
          timeoutMs,
          fetchImpl,
        );
        if (nativePayload !== undefined) {
          models = enrichModelsFromNative(models, nativePayload, defaults);
        }
      } catch {
        // Not an LM Studio server (or the native endpoint is unavailable);
        // keep the OpenAI-compatible results as-is.
      }
    }

    return {
      endpoint,
      online: true,
      latencyMs: Date.now() - startedAt,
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
  }
}

async function fetchJson(
  url: string,
  headers: Record<string, string>,
  timeoutMs: number,
  fetchImpl: typeof fetch,
): Promise<unknown | undefined> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, {
      method: "GET",
      headers,
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status} ${response.statusText}`.trim());
    }
    return await response.json();
  } catch (cause) {
    if (cause instanceof SyntaxError) {
      // Invalid JSON body — report as an empty payload rather than a
      // network-level failure.
      return undefined;
    }
    throw cause;
  } finally {
    clearTimeout(timer);
  }
}
