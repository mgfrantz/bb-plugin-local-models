import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { hermesAdapter } from "../src/adapters/hermes.js";
import { ompAdapter } from "../src/adapters/omp.js";
import { opencodeAdapter } from "../src/adapters/opencode.js";
import { piAdapter } from "../src/adapters/pi.js";
import { DEFAULT_PLUGIN_CONFIG, type PluginConfig } from "../src/contract.js";
import { formatDisplayName, parseDiscoveredModels, probeEndpoint } from "../src/discovery.js";
import { applyModelsToAgents, clearAllModelAllowlists, collectState } from "../src/sync.js";
import {
  buildLmStudioProbeUrl,
  buildModelsProbeUrl,
  canonicalConfigBaseUrl,
  normalizeBaseUrl,
  urlsMatch,
} from "../src/url.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "bb-local-models-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("URL helpers", () => {
  it("normalizes localhost and 127.0.0.1 equivalently", () => {
    expect(urlsMatch("http://localhost:8000/v1/", "http://127.0.0.1:8000/v1")).toBe(true);
    expect(urlsMatch("http://127.0.0.1:8000/v1", "http://127.0.0.1:1234/v1")).toBe(false);
    expect(normalizeBaseUrl("http://localhost:8000/v1/")).toBe("http://127.0.0.1:8000/v1");
  });

  it("builds probe and canonical config URLs", () => {
    expect(buildModelsProbeUrl("http://127.0.0.1:8000/v1")).toBe("http://127.0.0.1:8000/v1/models");
    expect(buildModelsProbeUrl("http://127.0.0.1:8000")).toBe("http://127.0.0.1:8000/v1/models");
    expect(canonicalConfigBaseUrl("http://127.0.0.1:8000")).toBe("http://127.0.0.1:8000/v1");
    expect(canonicalConfigBaseUrl("http://127.0.0.1:8000/v1/")).toBe("http://127.0.0.1:8000/v1");
    expect(buildLmStudioProbeUrl("http://127.0.0.1:1234/v1")).toBe(
      "http://127.0.0.1:1234/api/v0/models",
    );
    expect(buildLmStudioProbeUrl("http://127.0.0.1:1234/v1/models")).toBe(
      "http://127.0.0.1:1234/api/v0/models",
    );
    expect(buildLmStudioProbeUrl("http://127.0.0.1:1234")).toBe(
      "http://127.0.0.1:1234/api/v0/models",
    );
  });
});

describe("Model discovery parsing", () => {
  it("extracts SGLang/vLLM max_model_len and formats display names", () => {
    const endpoint = DEFAULT_PLUGIN_CONFIG.endpoints[0]!;
    const models = parseDiscoveredModels(
      {
        object: "list",
        data: [
          {
            id: "Qwen/Qwen4-35B-A3B",
            owned_by: "sglang",
            max_model_len: 65536,
          },
        ],
      },
      endpoint,
      DEFAULT_PLUGIN_CONFIG.modelDefaults,
    );

    expect(models).toHaveLength(1);
    expect(models[0]).toMatchObject({
      id: "Qwen/Qwen4-35B-A3B",
      displayName: "Qwen4-35B-A3B (local)",
      ownedBy: "sglang",
      contextWindow: 65536,
      maxTokens: 32768,
      contextFromApi: true,
      reasoning: true,
      tools: true,
      input: ["text", "image"],
    });
  });

  it("caps maxTokens for small context windows and handles llama.cpp meta.n_ctx_train", () => {
    const endpoint = DEFAULT_PLUGIN_CONFIG.endpoints[0]!;
    const models = parseDiscoveredModels(
      {
        data: [{ id: "small-model", meta: { n_ctx_train: 8192 } }],
      },
      endpoint,
      DEFAULT_PLUGIN_CONFIG.modelDefaults,
    );
    expect(models[0]?.contextWindow).toBe(8192);
    expect(models[0]?.maxTokens).toBe(4096);
    expect(formatDisplayName("org/MyModel")).toBe("MyModel (local)");
  });

  it("rewrites SGLang LoRA adapter cards to the parent:adapter request id", () => {
    const endpoint = DEFAULT_PLUGIN_CONFIG.endpoints[0]!;
    const models = parseDiscoveredModels(
      {
        object: "list",
        data: [
          { id: "Qwen/Qwen4-35B-A3B", owned_by: "sglang", max_model_len: 65536 },
          {
            id: "opencode",
            owned_by: "sglang",
            parent: "Qwen/Qwen4-35B-A3B",
          },
        ],
      },
      endpoint,
      DEFAULT_PLUGIN_CONFIG.modelDefaults,
    );

    expect(models.map((m) => m.id)).toEqual([
      "Qwen/Qwen4-35B-A3B",
      "Qwen/Qwen4-35B-A3B:opencode",
    ]);
    expect(models[1]?.displayName).toBe("opencode (adapter)");
    // Adapters inherit the default context window (their card has no context)
    expect(models[1]?.contextWindow).toBe(65536);
  });
});

describe("LM Studio native API enrichment", () => {
  const lmStudioEndpoint = {
    ...DEFAULT_PLUGIN_CONFIG.endpoints[0]!,
    id: "lmstudio",
    baseUrl: "http://127.0.0.1:1234/v1",
  };

  function makeLmStudioFetch(): typeof fetch {
    return async (input) => {
      const url = typeof input === "string" ? input : input.url;
      if (url.endsWith("/v1/models")) {
        // LM Studio's OpenAI-compatible endpoint is sparse: no context metadata.
        return new Response(
          JSON.stringify({
            object: "list",
            data: [
              { id: "qwen2.5-7b-instruct", object: "model", owned_by: "organization_owner" },
              { id: "text-embedding-nomic-embed-text-v1.5", object: "model" },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith("/api/v0/models")) {
        // Native REST API: rich metadata, including effective context lengths.
        return new Response(
          JSON.stringify({
            object: "list",
            data: [
              {
                id: "qwen2.5-7b-instruct",
                object: "model",
                type: "llm",
                state: "loaded",
                max_context_length: 32768,
                loaded_context_length: 16384,
              },
              {
                id: "text-embedding-nomic-embed-text-v1.5",
                object: "model",
                type: "embeddings",
                state: "not-loaded",
                max_context_length: 2048,
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    };
  }

  it("fills context from loaded_context_length and drops embedding models", async () => {
    const status = await probeEndpoint(lmStudioEndpoint, DEFAULT_PLUGIN_CONFIG.modelDefaults, {
      fetchImpl: makeLmStudioFetch(),
    });

    expect(status.online).toBe(true);
    expect(status.error).toBeUndefined();
    // Embedding models are useless in agent configs and must not be synced.
    expect(status.models.map((m) => m.id)).toEqual(["qwen2.5-7b-instruct"]);
    expect(status.models[0]).toMatchObject({
      contextWindow: 16384,
      maxTokens: 8192,
      contextFromApi: true,
    });
  });

  it("falls back to max_context_length when the model is not loaded", async () => {
    const fetchImpl: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input.url;
      if (url.endsWith("/v1/models")) {
        return new Response(JSON.stringify({ data: [{ id: "llama-3-8b" }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(
        JSON.stringify({
          data: [{ id: "llama-3-8b", type: "llm", state: "not-loaded", max_context_length: 131072 }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const status = await probeEndpoint(lmStudioEndpoint, DEFAULT_PLUGIN_CONFIG.modelDefaults, {
      fetchImpl,
    });

    expect(status.models[0]).toMatchObject({
      contextWindow: 131072,
      maxTokens: 32768,
      contextFromApi: true,
    });
  });

  it("keeps OpenAI-compatible results untouched when the native endpoint is missing", async () => {
    const endpoint = {
      ...lmStudioEndpoint,
      apiKey: undefined,
    };
    const fetchImpl: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input.url;
      if (url.endsWith("/v1/models")) {
        return new Response(JSON.stringify({ data: [{ id: "some-model" }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    };

    const status = await probeEndpoint(endpoint, DEFAULT_PLUGIN_CONFIG.modelDefaults, {
      fetchImpl,
    });

    expect(status.online).toBe(true);
    expect(status.error).toBeUndefined();
    expect(status.models).toHaveLength(1);
    expect(status.models[0]).toMatchObject({
      id: "some-model",
      contextWindow: 65536,
      contextFromApi: false,
    });
  });
});

describe("Agent config adapters & end-to-end sync", () => {
  it("matches existing provider keys by URL, preserves unrelated fields, and replaces models across OpenCode, Pi, and OMP", async () => {
    const dir = await makeTempDir();
    const opencodePath = join(dir, "opencode.json");
    const piPath = join(dir, "models.json");
    const ompPath = join(dir, "models.yml");

    await writeFile(
      opencodePath,
      JSON.stringify(
        {
          $schema: "https://opencode.ai/config.json",
          policies: [{ action: "provider.use", resource: "opencode", effect: "deny" }],
          providers: {
            tensorfold: {
              name: "TensorFold (local)",
              package: "@opencode/ai/providers/openai-compatible",
              settings: { baseURL: "http://127.0.0.1:8000/v1" },
              models: {
                "Qwen3.8-Flash-Next": {
                  name: "Qwen3.8 Flash Next (local)",
                  capabilities: { tools: true, input: ["text", "image"], output: ["text"] },
                  limit: { context: 262144, output: 32768 },
                },
              },
            },
            other: {
              name: "Other",
              package: "@opencode/ai/providers/openai-compatible",
              settings: { baseURL: "http://127.0.0.1:9999/v1" },
              models: { keepme: { name: "Keep Me" } },
            },
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    await writeFile(
      piPath,
      JSON.stringify(
        {
          $schema: "https://pi.dev/schemas/models.schema.json",
          providers: {
            "qwen-local": {
              name: "Local Qwen (TensorFold)",
              baseUrl: "http://127.0.0.1:8000/v1",
              api: "openai-completions",
              apiKey: "local",
              models: [
                {
                  id: "Qwen/Qwen4-35B-A3B",
                  name: "Qwen4 35B-A3B BF16 (local)",
                  reasoning: true,
                  input: ["text", "image"],
                  contextWindow: 65536,
                  maxTokens: 32768,
                },
              ],
            },
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    await writeFile(
      ompPath,
      [
        "providers:",
        "  qwen-local:",
        "    baseUrl: http://127.0.0.1:8000/v1",
        "    api: openai-completions",
        "    auth: none",
        "    models:",
        "    - id: Qwen3.8-Flash-Next",
        "      name: Qwen3.8 Flash Next (local)",
        "      reasoning: true",
        "      input:",
        "      - text",
        "      - image",
        "      contextWindow: 262144",
        "      maxTokens: 32768",
        "",
      ].join("\n"),
      "utf8",
    );

    const mockFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          object: "list",
          data: [
            {
              id: "Qwen/Qwen4-35B-A3B",
              owned_by: "sglang",
              max_model_len: 65536,
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );

    const config: PluginConfig = {
      ...DEFAULT_PLUGIN_CONFIG,
      agents: {
        opencode: { enabled: true, configPath: opencodePath },
        pi: { enabled: true, configPath: piPath },
        omp: { enabled: true, configPath: ompPath },
      },
    };

    const before = await collectState(config, {
      adapters: [opencodeAdapter, piAdapter, ompAdapter],
      probeOptions: { fetchImpl: mockFetch },
    });

    // All 3 are out of sync: OpenCode & OMP have stale models + legacy provider keys,
    // and Pi has legacy provider key `qwen-local` -> `local-inference`.
    expect(before.outOfSyncCount).toBe(3);
    expect(before.agents.find((a) => a.id === "opencode")?.inSync).toBe(false);
    expect(before.agents.find((a) => a.id === "pi")?.inSync).toBe(false);
    expect(before.agents.find((a) => a.id === "omp")?.inSync).toBe(false);

    const applied = await applyModelsToAgents(
      config,
      {},
      {
        adapters: [opencodeAdapter, piAdapter, ompAdapter],
        probeOptions: { fetchImpl: mockFetch },
      },
    );

    expect(applied.results).toHaveLength(3);
    expect(applied.results.every((r) => r.ok)).toBe(true);
    expect(applied.state.outOfSyncCount).toBe(0);

    // Verify OpenCode migrated `tensorfold` -> `local-inference`, kept `policies` and `other`
    const opencodeAfter = JSON.parse(await readFile(opencodePath, "utf8"));
    expect(opencodeAfter.policies).toHaveLength(1);
    expect(opencodeAfter.providers.other.models.keepme.name).toBe("Keep Me");
    expect(opencodeAfter.providers.tensorfold).toBeUndefined();
    expect(opencodeAfter.providers["local-inference"].name).toBe("Local Inference");
    expect(Object.keys(opencodeAfter.providers["local-inference"].models)).toEqual([
      "Qwen/Qwen4-35B-A3B",
    ]);
    expect(opencodeAfter.providers["local-inference"].models["Qwen/Qwen4-35B-A3B"].limit).toEqual({
      context: 65536,
      output: 32768,
    });

    // Verify Pi migrated `qwen-local` -> `local-inference`
    const piAfter = JSON.parse(await readFile(piPath, "utf8"));
    expect(piAfter.providers["qwen-local"]).toBeUndefined();
    expect(piAfter.providers["local-inference"].name).toBe("Local Inference");
    expect(piAfter.providers["local-inference"].models).toHaveLength(1);
    expect(piAfter.providers["local-inference"].models[0].id).toBe("Qwen/Qwen4-35B-A3B");

    // Verify OMP migrated `qwen-local` -> `local-inference` and wrote valid YAML
    const ompAfter = parseYaml(await readFile(ompPath, "utf8"));
    expect(ompAfter.providers["qwen-local"]).toBeUndefined();
    expect(ompAfter.providers["local-inference"].auth).toBe("none");
    expect(ompAfter.providers["local-inference"].models).toHaveLength(1);
    expect(ompAfter.providers["local-inference"].models[0]).toMatchObject({
      id: "Qwen/Qwen4-35B-A3B",
      contextWindow: 65536,
      maxTokens: 32768,
    });
  });

  it("matches Hermes providers by api URL, renames the key, fixes model.provider, and replaces models", async () => {
    const dir = await makeTempDir();
    const hermesPath = join(dir, "config.yaml");
    await writeFile(
      hermesPath,
      [
        "model:",
        "  default: qwen3.8-flash-next",
        "  provider: custom:vllm",
        "  context_length: 262144",
        "  api_key: dummy-not-needed",
        "  base_url: http://localhost:8000/v1",
        "providers:",
        "  vllm:",
        "    api: http://localhost:8000/v1",
        "    name: vllm",
        "    models:",
        "      qwen3.8-flash-next: {}",
        "    discover_models: false",
        "    transport: chat_completions",
        "custom_providers: []",
        "",
      ].join("\n"),
      "utf8",
    );

    const mockFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          object: "list",
          data: [
            {
              id: "Qwen/Qwen4-35B-A3B",
              owned_by: "sglang",
              max_model_len: 65536,
            },
            {
              id: "Qwen/Qwen4-35B-A3B:qwen4-opencode",
              owned_by: "sglang",
              parent: "Qwen/Qwen4-35B-A3B",
              max_model_len: 65536,
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );

    const config: PluginConfig = {
      ...DEFAULT_PLUGIN_CONFIG,
      agents: { hermes: { enabled: true, configPath: hermesPath } },
    };

    const before = await collectState(config, {
      adapters: [hermesAdapter],
      probeOptions: { fetchImpl: mockFetch },
    });
    expect(before.outOfSyncCount).toBe(1);
    const hermesMatch = before.agents[0]!.endpointMatches[0]!;
    expect(hermesMatch.matchedProviderKey).toBe("vllm");
    expect(hermesMatch.configuredModels.map((m) => m.id)).toEqual([
      "qwen3.8-flash-next",
    ]);

    const applied = await applyModelsToAgents(
      config,
      {},
      { adapters: [hermesAdapter], probeOptions: { fetchImpl: mockFetch } },
    );
    expect(applied.results).toHaveLength(1);
    expect(applied.results[0]!.ok).toBe(true);
    expect(applied.state.outOfSyncCount).toBe(0);

    const after = parseYaml(await readFile(hermesPath, "utf8"));
    // Renamed provider key with the model.provider reference kept valid
    expect(after.providers.vllm).toBeUndefined();
    expect(after.providers["local-inference"].api).toBe("http://127.0.0.1:8000/v1");
    expect(after.providers["local-inference"].name).toBe("vllm");
    expect(after.providers["local-inference"].transport).toBe("chat_completions");
    expect(after.providers["local-inference"].discover_models).toBe(false);
    expect(after.providers["local-inference"].models).toEqual({
      "Qwen/Qwen4-35B-A3B": {},
      "Qwen/Qwen4-35B-A3B:qwen4-opencode": {},
    });
    expect(after.model.provider).toBe("custom:local-inference");
    // The old default model is gone, so the selection is retargeted to a
    // synced model with that model's context length.
    expect(after.model.default).toBe("Qwen/Qwen4-35B-A3B");
    expect(after.model.context_length).toBe(65536);
    expect(after.model.base_url).toBe("http://127.0.0.1:8000/v1");
    // Unrelated top-level content is preserved
    expect(after.custom_providers).toEqual([]);
  });

  it("honors per-agent model allowlists when syncing and when checking sync state", async () => {
    const dir = await makeTempDir();
    const opencodePath = join(dir, "opencode.json");
    const ompPath = join(dir, "models.yml");

    const mockFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          object: "list",
          data: [
            { id: "Qwen/Qwen4-35B-A3B", owned_by: "sglang", max_model_len: 65536 },
            { id: "opencode", owned_by: "sglang", parent: "Qwen/Qwen4-35B-A3B" },
            { id: "pi", owned_by: "sglang", parent: "Qwen/Qwen4-35B-A3B" },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );

    const config: PluginConfig = {
      ...DEFAULT_PLUGIN_CONFIG,
      agents: {
        // Bare adapter name in the allowlist; omp has no allowlist.
        opencode: { enabled: true, configPath: opencodePath, models: ["opencode"] },
        omp: { enabled: true, configPath: ompPath },
      },
    };

    const applied = await applyModelsToAgents(
      config,
      {},
      { adapters: [opencodeAdapter, ompAdapter], probeOptions: { fetchImpl: mockFetch } },
    );
    expect(applied.results).toHaveLength(2);
    expect(applied.results.every((r) => r.ok)).toBe(true);
    expect(applied.state.outOfSyncCount).toBe(0);

    // OpenCode got only its harness adapter (colon-form request id), not the
    // base model or the pi adapter, and remains in sync while others run.
    const opencodeAfter = JSON.parse(await readFile(opencodePath, "utf8"));
    expect(Object.keys(opencodeAfter.providers["local-inference"].models)).toEqual([
      "Qwen/Qwen4-35B-A3B:opencode",
    ]);
    expect(
      applied.state.agents.find((a) => a.id === "opencode")?.inSync,
    ).toBe(true);

    // OMP (no allowlist) received every running model.
    const ompAfter = parseYaml(await readFile(ompPath, "utf8"));
    expect(ompAfter.providers["local-inference"].models.map((m: { id: string }) => m.id)).toEqual([
      "Qwen/Qwen4-35B-A3B",
      "Qwen/Qwen4-35B-A3B:opencode",
      "Qwen/Qwen4-35B-A3B:pi",
    ]);
  });

  it("reports stale configured models when the allowlist matches no running models", async () => {
    const dir = await makeTempDir();
    const opencodePath = join(dir, "opencode.json");
    await writeFile(
      opencodePath,
      JSON.stringify(
        {
          providers: {
            "local-inference": {
              name: "Local Inference",
              settings: { baseURL: "http://127.0.0.1:8000/v1" },
              models: { "Qwen/Qwen4-35B-A3B:opencode": { name: "Stale adapter" } },
            },
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    const mockFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          object: "list",
          data: [{ id: "nemochonk-nano", owned_by: "sglang", max_model_len: 32768 }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );

    const config: PluginConfig = {
      ...DEFAULT_PLUGIN_CONFIG,
      agents: {
        opencode: { enabled: true, configPath: opencodePath, models: ["opencode"] },
      },
    };

    const state = await collectState(config, {
      adapters: [opencodeAdapter],
      probeOptions: { fetchImpl: mockFetch },
    });

    expect(state.outOfSyncCount).toBe(1);
    const agent = state.agents.find((a) => a.id === "opencode")!;
    expect(agent.inSync).toBe(false);
    expect(agent.syncSummary).toContain("Allowlist matches no running models");
    expect(agent.syncSummary).toContain("Qwen/Qwen4-35B-A3B:opencode");
    const match = agent.endpointMatches[0]!;
    expect(match.inSync).toBe(false);
    expect(match.syncSummary).toBe(
      "Allowlist matches no running models; config has stale IDs: Qwen/Qwen4-35B-A3B:opencode",
    );
  });

  it("reports no running models as in-sync when the allowlist matches none and config has no models", async () => {
    const dir = await makeTempDir();
    const opencodePath = join(dir, "opencode.json");
    await writeFile(
      opencodePath,
      JSON.stringify(
        {
          providers: {
            "local-inference": {
              name: "Local Inference",
              settings: { baseURL: "http://127.0.0.1:8000/v1" },
              models: {},
            },
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    const mockFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          object: "list",
          data: [{ id: "nemochonk-nano", owned_by: "sglang", max_model_len: 32768 }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );

    const config: PluginConfig = {
      ...DEFAULT_PLUGIN_CONFIG,
      agents: {
        opencode: { enabled: true, configPath: opencodePath, models: ["opencode"] },
      },
    };

    const state = await collectState(config, {
      adapters: [opencodeAdapter],
      probeOptions: { fetchImpl: mockFetch },
    });

    expect(state.outOfSyncCount).toBe(0);
    const agent = state.agents.find((a) => a.id === "opencode")!;
    expect(agent.inSync).toBe(true);
    expect(agent.endpointMatches[0]!.syncSummary).toBe("No running models");
  });

  it("reports skipped sync results with an actionable reason when the allowlist matches no running models", async () => {
    const dir = await makeTempDir();
    const opencodePath = join(dir, "opencode.json");
    const staleConfig = JSON.stringify(
      {
        providers: {
          "local-inference": {
            name: "Local Inference",
            settings: { baseURL: "http://127.0.0.1:8000/v1" },
            models: { "Qwen/Qwen4-35B-A3B:opencode": { name: "Stale adapter" } },
          },
        },
      },
      null,
      2,
    );
    await writeFile(opencodePath, staleConfig, "utf8");

    const mockFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          object: "list",
          data: [{ id: "nemochonk-nano", owned_by: "sglang", max_model_len: 32768 }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );

    const config: PluginConfig = {
      ...DEFAULT_PLUGIN_CONFIG,
      agents: {
        opencode: { enabled: true, configPath: opencodePath, models: ["opencode"] },
      },
    };

    const applied = await applyModelsToAgents(
      config,
      {},
      { adapters: [opencodeAdapter], probeOptions: { fetchImpl: mockFetch } },
    );

    expect(applied.results).toHaveLength(1);
    const result = applied.results[0]!;
    expect(result.ok).toBe(false);
    expect(result.status).toBe("skipped");
    expect(result.writtenModels).toEqual([]);
    expect(result.reason).toContain("Allowlist matches no running models");
    expect(result.reason).toContain(
      "config has stale IDs: Qwen/Qwen4-35B-A3B:opencode",
    );
    expect(result.hint).toContain("agent opencode --all-models");
    expect(result.action).toBe("clear-allowlist");
    expect(await readFile(opencodePath, "utf8")).toBe(staleConfig);
    expect(applied.state.outOfSyncCount).toBe(1);
  });

  it("writes all running models when the allowlist is explicitly empty", async () => {
    const dir = await makeTempDir();
    const opencodePath = join(dir, "opencode.json");
    await writeFile(
      opencodePath,
      JSON.stringify(
        {
          providers: {
            "local-inference": {
              name: "Local Inference",
              settings: { baseURL: "http://127.0.0.1:8000/v1" },
              models: {},
            },
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    const mockFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          object: "list",
          data: [
            { id: "Qwen/Qwen4-35B-A3B", owned_by: "sglang", max_model_len: 65536 },
            { id: "opencode", owned_by: "sglang", parent: "Qwen/Qwen4-35B-A3B" },
            { id: "pi", owned_by: "sglang", parent: "Qwen/Qwen4-35B-A3B" },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );

    const config: PluginConfig = {
      ...DEFAULT_PLUGIN_CONFIG,
      agents: {
        opencode: { enabled: true, configPath: opencodePath, models: [] },
      },
    };

    const applied = await applyModelsToAgents(
      config,
      {},
      { adapters: [opencodeAdapter], probeOptions: { fetchImpl: mockFetch } },
    );

    expect(applied.results).toHaveLength(1);
    const result = applied.results[0]!;
    expect(result.ok).toBe(true);
    expect(result.status).toBe("applied");
    expect(result.writtenModels).toEqual([
      "Qwen/Qwen4-35B-A3B",
      "Qwen/Qwen4-35B-A3B:opencode",
      "Qwen/Qwen4-35B-A3B:pi",
    ]);
    const opencodeAfter = JSON.parse(await readFile(opencodePath, "utf8"));
    expect(Object.keys(opencodeAfter.providers["local-inference"].models)).toEqual([
      "Qwen/Qwen4-35B-A3B",
      "Qwen/Qwen4-35B-A3B:opencode",
      "Qwen/Qwen4-35B-A3B:pi",
    ]);
    expect(applied.state.outOfSyncCount).toBe(0);
  });
});

describe("clearAllModelAllowlists", () => {
  it("clears every agent's allowlist, preserving other override fields", () => {
    const config: PluginConfig = {
      ...DEFAULT_PLUGIN_CONFIG,
      agents: {
        opencode: { enabled: true, configPath: "/tmp/opencode.json", models: ["opencode"] },
        pi: { enabled: false, models: ["pi", "Qwen/Qwen4-35B-A3B"] },
        omp: { enabled: true, configPath: "/tmp/models.yml" },
        hermes: { models: ["hermes"] },
      },
    };

    const cleared = clearAllModelAllowlists(config);

    expect(cleared.agents.opencode).toEqual({ enabled: true, configPath: "/tmp/opencode.json" });
    expect(cleared.agents.pi).toEqual({ enabled: false });
    expect(cleared.agents.omp).toEqual({ enabled: true, configPath: "/tmp/models.yml" });
    // models-only override drops entirely; it was the defaults plus a pin.
    expect(cleared.agents.hermes).toBeUndefined();
    // Input untouched.
    expect(config.agents.opencode?.models).toEqual(["opencode"]);
    expect(cleared.endpoints).toBe(config.endpoints);
  });

  it("syncs all running models to a previously pinned agent after clearing", async () => {
    const dir = await makeTempDir();
    const opencodePath = join(dir, "opencode.json");
    const mockFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          object: "list",
          data: [
            { id: "Qwen/Qwen4-35B-A3B", owned_by: "sglang", max_model_len: 65536 },
            { id: "opencode", owned_by: "sglang", parent: "Qwen/Qwen4-35B-A3B" },
            { id: "pi", owned_by: "sglang", parent: "Qwen/Qwen4-35B-A3B" },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );

    const pinned: PluginConfig = {
      ...DEFAULT_PLUGIN_CONFIG,
      agents: {
        opencode: { enabled: true, configPath: opencodePath, models: ["opencode"] },
      },
    };

    const applied = await applyModelsToAgents(
      clearAllModelAllowlists(pinned),
      {},
      { adapters: [opencodeAdapter], probeOptions: { fetchImpl: mockFetch } },
    );

    expect(applied.results[0]?.writtenModels).toEqual([
      "Qwen/Qwen4-35B-A3B",
      "Qwen/Qwen4-35B-A3B:opencode",
      "Qwen/Qwen4-35B-A3B:pi",
    ]);
    expect(applied.state.outOfSyncCount).toBe(0);
  });
});
