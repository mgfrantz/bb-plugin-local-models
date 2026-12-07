import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { ompAdapter } from "../src/adapters/omp.js";
import { opencodeAdapter } from "../src/adapters/opencode.js";
import { piAdapter } from "../src/adapters/pi.js";
import { DEFAULT_PLUGIN_CONFIG, type PluginConfig } from "../src/contract.js";
import { formatDisplayName, parseDiscoveredModels } from "../src/discovery.js";
import { applyModelsToAgents, collectState } from "../src/sync.js";
import {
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
});
