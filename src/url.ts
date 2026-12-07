/**
 * Normalize an OpenAI-compatible base URL for display, probing, and matching.
 * Treats `localhost` and `127.0.0.1` as equivalent and strips trailing slashes.
 */
export function normalizeBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  try {
    const url = new URL(trimmed);
    const host =
      url.hostname === "localhost" || url.hostname === "[::1]"
        ? "127.0.0.1"
        : url.hostname.toLowerCase();
    const port = url.port ? `:${url.port}` : "";
    const pathname = url.pathname.replace(/\/+$/, "");
    return `${url.protocol}//${host}${port}${pathname}`;
  } catch {
    return trimmed.toLowerCase();
  }
}

export function urlsMatch(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  return normalizeBaseUrl(a) === normalizeBaseUrl(b);
}

/**
 * Resolve the `/models` probe URL for an endpoint.
 * Handles both `http://127.0.0.1:8000/v1` and `http://127.0.0.1:8000`.
 */
export function buildModelsProbeUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  if (trimmed.endsWith("/models")) {
    return trimmed;
  }
  if (trimmed.endsWith("/v1")) {
    return `${trimmed}/models`;
  }
  return `${trimmed}/v1/models`;
}

/**
 * Resolve the native LM Studio REST probe URL for an endpoint.
 * LM Studio serves richer model metadata (context lengths, quantization,
 * loaded state) at `<server>/api/v0/models`, outside the OpenAI-compatible
 * `/v1` prefix. Unknown paths on non-LM Studio servers simply 404.
 */
export function buildLmStudioProbeUrl(baseUrl: string): string {
  let trimmed = baseUrl.trim().replace(/\/+$/, "");
  if (trimmed.endsWith("/models")) {
    trimmed = trimmed.slice(0, -"/models".length).replace(/\/+$/, "");
  }
  if (trimmed.endsWith("/v1")) {
    trimmed = trimmed.slice(0, -"/v1".length).replace(/\/+$/, "");
  }
  return `${trimmed}/api/v0/models`;
}

/**
 * Ensure a clean baseUrl string for writing into agent configs (preserves user's
 * host spelling, strips trailing slash, ensures `/v1` if no path was provided).
 */
export function canonicalConfigBaseUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  try {
    const url = new URL(trimmed);
    if (url.pathname === "" || url.pathname === "/") {
      return `${trimmed}/v1`;
    }
    return trimmed;
  } catch {
    return trimmed;
  }
}
