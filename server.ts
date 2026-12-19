import { randomUUID } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  DEFAULT_PLUGIN_CONFIG,
  pluginConfigSchema,
  rpcContract,
  type PluginConfig,
} from "./src/contract.js";
import { getAdapter, BUILT_IN_ADAPTERS } from "./src/adapters/registry.js";
import { applyModelsToAgents, clearAllModelAllowlists, collectState } from "./src/sync.js";
import { canonicalConfigBaseUrl } from "./src/url.js";

export { rpcContract } from "./src/contract.js";
export type {
  AgentStatus,
  ApplyAgentResult,
  ApplyInput,
  ApplyResponse,
  ConfiguredModelSummary,
  DiscoveredModel,
  EndpointAgentMatch,
  EndpointConfig,
  EndpointStatus,
  LocalModelsState,
  Modality,
  ModelDefaults,
  ModelOverrideInput,
  PluginConfig,
} from "./src/contract.js";

const CONFIG_KEY = "config";
const STATE_CHANGED_CHANNEL = "local-models-changed";

/**
 * BB's RPC boundary rejects object properties whose value is literally `undefined`.
 * Recursively omit `undefined` keys so every RPC return value is a strict JSON value.
 */
function toStrictJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function parseFlagValues(argv: string[], flag: string): string[] {
  const values: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === flag && i + 1 < argv.length) {
      values.push(argv[i + 1]!);
      i += 1;
    }
  }
  return values;
}

function parseSingleFlag(argv: string[], flag: string): string | undefined {
  const values = parseFlagValues(argv, flag);
  return values.length > 0 ? values[values.length - 1] : undefined;
}

function stripFlags(argv: string[], valueFlags: readonly string[]): string[] {
  const valueFlagSet = new Set(valueFlags);
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (token === "--json") continue;
    if (valueFlagSet.has(token)) {
      i += 1;
      continue;
    }
    positional.push(token);
  }
  return positional;
}

export default async function plugin(bb: BbPluginApi) {
  bb.log.info("loaded");

  async function readConfig(): Promise<PluginConfig> {
    const stored = await bb.storage.kv.get<unknown>(CONFIG_KEY);
    if (!stored) return structuredClone(DEFAULT_PLUGIN_CONFIG);
    const parsed = pluginConfigSchema.safeParse(stored);
    if (!parsed.success) {
      bb.log.warn("stored config invalid, falling back to defaults");
      return structuredClone(DEFAULT_PLUGIN_CONFIG);
    }
    return parsed.data;
  }

  async function writeConfig(next: PluginConfig): Promise<PluginConfig> {
    const parsed = pluginConfigSchema.parse(next);
    await bb.storage.kv.set(CONFIG_KEY, parsed);
    bb.realtime.publish(STATE_CHANGED_CHANNEL, { updatedAt: Date.now() });
    return parsed;
  }

  bb.rpc.register(rpcContract, {
    state_get: async () => {
      const config = await readConfig();
      return toStrictJson(await collectState(config));
    },

    models_apply: async (input) => {
      const config = await readConfig();
      const response = await applyModelsToAgents(config, input);
      bb.realtime.publish(STATE_CHANGED_CHANNEL, {
        updatedAt: Date.now(),
        outOfSyncCount: response.state.outOfSyncCount,
      });
      return toStrictJson(response);
    },

    config_save: async (input) => {
      const saved = await writeConfig(input);
      return toStrictJson(await collectState(saved));
    },
  });

  const usage = [
    "Usage:",
    "  bb local-models status [--json]",
    "  bb local-models sync [--agent <id>] [--endpoint <id>] [--model <id>] [--json]",
    "  bb local-models agent <id> [--enable|--disable] [--config-path <path>] [--models <id,id,...>|--all-models] [--json]",
    "  bb local-models clear-allowlists [--json]",
    "  bb local-models endpoints [--json]",
    "  bb local-models add-endpoint <url> [--name <name>] [--key <providerKey>] [--json]",
    "  bb local-models remove-endpoint <id> [--json]",
    "",
    "Agent ids: opencode, pi, omp, hermes. `--models` pins a persistent per-agent",
    "model allowlist (matched against the full discovered id or the bare adapter",
    "name); `--all-models` clears the allowlist so every running model syncs.",
    "`clear-allowlists` clears every agent's allowlist at once (run `sync` to apply).",
  ].join("\n");

  bb.cli.register({
    name: "local-models",
    summary: "Inspect running local models and sync them to OpenCode, Pi, OMP, and Hermes",
    commands: [
      {
        name: "status",
        summary: "Probe local endpoints and check agent config sync status",
        usage: "bb local-models status [--json]",
      },
      {
        name: "sync",
        summary: "Apply running local models to enabled agent configs",
        usage:
          "bb local-models sync [--agent <id>] [--endpoint <id>] [--model <id>] [--json]",
      },
      {
        name: "agent",
        summary:
          "Show or configure an agent (enable/disable, config path, model allowlist)",
        usage:
          "bb local-models agent <id> [--enable|--disable] [--config-path <path>] [--models <id,id,...>|--all-models] [--json]",
      },
      {
        name: "endpoints",
        summary: "List configured local OpenAI-compatible endpoints",
        usage: "bb local-models endpoints [--json]",
      },
      {
        name: "add-endpoint",
        summary: "Add a local OpenAI-compatible endpoint",
        usage:
          "bb local-models add-endpoint <url> [--name <name>] [--key <providerKey>] [--json]",
      },
      {
        name: "remove-endpoint",
        summary: "Remove a configured endpoint by id",
        usage: "bb local-models remove-endpoint <id> [--json]",
      },
      {
        name: "clear-allowlists",
        summary: "Clear every agent's model allowlist (then run sync to apply)",
        usage: "bb local-models clear-allowlists [--json]",
      },
    ],
    async run(argv) {
      const json = argv.includes("--json");
      const [command, ...rest] = stripFlags(argv, [
        "--agent",
        "--endpoint",
        "--model",
        "--name",
        "--key",
        "--config-path",
      ]);

      const reply = (value: unknown, text: string) => ({
        exitCode: 0,
        stdout: json ? JSON.stringify(value, null, 2) : text,
      });

      switch (command) {
        case undefined:
        case "help":
        case "--help":
          return { exitCode: 0, stdout: usage };

        case "status": {
          const config = await readConfig();
          const state = await collectState(config);
          const lines: string[] = [];
          lines.push("Endpoints:");
          for (const ep of state.endpoints) {
            const status = ep.online
              ? `online (${ep.models.length} model${ep.models.length === 1 ? "" : "s"})`
              : `offline (${ep.error ?? "unreachable"})`;
            lines.push(`  - ${ep.endpoint.name} [${ep.endpoint.id}] ${ep.endpoint.baseUrl} — ${status}`);
            for (const model of ep.models) {
              lines.push(
                `      * ${model.id} (ctx ${model.contextWindow.toLocaleString()}, max ${model.maxTokens.toLocaleString()}${model.ownedBy ? `, ${model.ownedBy}` : ""})`,
              );
            }
          }
          lines.push("Agents:");
          for (const agent of state.agents) {
            const flag = !agent.enabled
              ? "disabled"
              : agent.inSync
                ? "in-sync"
                : "out-of-sync";
            lines.push(`  - ${agent.name} [${flag}] (${agent.configPath}): ${agent.syncSummary}`);
          }
          return reply(state, lines.join("\n"));
        }

        case "sync": {
          const config = await readConfig();
          const agentIds = parseFlagValues(argv, "--agent");
          const endpointIds = parseFlagValues(argv, "--endpoint");
          const modelIds = parseFlagValues(argv, "--model");
          const response = await applyModelsToAgents(config, {
            agentIds: agentIds.length > 0 ? agentIds : undefined,
            endpointIds: endpointIds.length > 0 ? endpointIds : undefined,
            modelIds: modelIds.length > 0 ? modelIds : undefined,
          });
          bb.realtime.publish(STATE_CHANGED_CHANNEL, {
            updatedAt: Date.now(),
            outOfSyncCount: response.state.outOfSyncCount,
          });
          if (response.results.length === 0) {
            return reply(response, "No online local models to sync.");
          }
          const lines: string[] = [];
          for (const r of response.results) {
            if (r.ok) {
              lines.push(
                `[ok] ${r.agentName} (${r.providerKey}): ${r.writtenModels.join(", ")}`,
              );
            } else if (r.status === "skipped") {
              lines.push(
                `[skipped] ${r.agentName} (${r.endpointName}): ${r.reason ?? "skipped"}`,
              );
              if (r.hint) lines.push(`    hint: ${r.hint}`);
            } else {
              lines.push(
                `[error] ${r.agentName} (${r.endpointName}): ${r.error ?? "failed"}`,
              );
            }
          }
          const anyFailed = response.results.some((r) => r.status === "failed");
          const anyWritten = response.results.some((r) => r.ok);
          const anySkipped = response.results.some((r) => r.status === "skipped");
          if (!anyWritten && anySkipped) {
            lines.push(
              "Nothing was written: every target agent-endpoint pair was skipped.",
            );
          }
          return {
            exitCode: anyFailed || (!anyWritten && anySkipped) ? 1 : 0,
            stdout: json ? JSON.stringify(response, null, 2) : lines.join("\n"),
          };
        }

        case "agent": {
          const config = await readConfig();
          const agentId = rest[0]?.trim();
          if (!agentId) {
            return { exitCode: 1, stderr: usage };
          }
          const adapter = getAdapter(agentId);
          if (!adapter) {
            return {
              exitCode: 1,
              stderr: `Unknown agent "${agentId}". Known agents: ${BUILT_IN_ADAPTERS.map((a) => a.id).join(", ")}.`,
            };
          }

          const existing = config.agents[agentId] ?? { enabled: true };
          let next: typeof existing = { ...existing };

          const enable = argv.includes("--enable");
          const disable = argv.includes("--disable");
          if (enable && disable) {
            return {
              exitCode: 1,
              stderr: "Use either --enable or --disable, not both.",
            };
          }
          if (enable || disable) {
            next.enabled = enable;
          }

          const configPath = parseSingleFlag(argv, "--config-path")?.trim();
          if (configPath) {
            next.configPath = configPath;
          }

          if (argv.includes("--all-models")) {
            if (argv.includes("--models")) {
              return {
                exitCode: 1,
                stderr: "Use either --models or --all-models, not both.",
              };
            }
            next = { ...next, models: undefined };
          } else if (argv.includes("--models")) {
            const raw = parseSingleFlag(argv, "--models") ?? "";
            next = {
              ...next,
              models: raw
                .split(",")
                .map((entry) => entry.trim())
                .filter((entry) => entry !== ""),
            };
          }

          const saved = await writeConfig({
            ...config,
            agents: { ...config.agents, [agentId]: next },
          });
          const state = await collectState(saved);
          const agentStatus = state.agents.find((a) => a.id === agentId);
          const summary = agentStatus
            ? `${agentStatus.name} [${agentStatus.enabled ? (agentStatus.inSync ? "in-sync" : "out-of-sync") : "disabled"}] (${agentStatus.configPath}): ${agentStatus.syncSummary}`
            : `${adapter.name} updated`;
          return reply(
            { agent: next, state },
            `Updated ${adapter.name}: ${summary}`,
          );
        }

        case "endpoints": {
          const config = await readConfig();
          const lines = config.endpoints.map(
            (ep) =>
              `${ep.id}  ${ep.enabled ? "enabled " : "disabled"}  ${ep.name}  ${ep.baseUrl} (default key: ${ep.defaultProviderKey})`,
          );
          return reply(config.endpoints, lines.join("\n"));
        }

        case "add-endpoint": {
          const rawUrl = rest[0]?.trim();
          if (!rawUrl) {
            return { exitCode: 1, stderr: usage };
          }
          const baseUrl = canonicalConfigBaseUrl(rawUrl);
          const name = parseSingleFlag(argv, "--name")?.trim() || baseUrl;
          const defaultProviderKey =
            parseSingleFlag(argv, "--key")?.trim() || "local-inference";
          const config = await readConfig();
          const id = `ep-${randomUUID().slice(0, 6)}`;
          const nextEndpoint = {
            id,
            name,
            baseUrl,
            apiKey: "local",
            defaultProviderKey,
            enabled: true,
          };
          const saved = await writeConfig({
            ...config,
            endpoints: [...config.endpoints, nextEndpoint],
          });
          return reply(nextEndpoint, `Added endpoint ${id}: ${name} (${baseUrl}). Total: ${saved.endpoints.length}`);
        }

        case "remove-endpoint": {
          const targetId = rest[0]?.trim();
          if (!targetId) {
            return { exitCode: 1, stderr: usage };
          }
          const config = await readConfig();
          const remaining = config.endpoints.filter((ep) => ep.id !== targetId);
          if (remaining.length === config.endpoints.length) {
            return {
              exitCode: 1,
              stderr: `No endpoint found with id "${targetId}".`,
            };
          }
          if (remaining.length === 0) {
            return {
              exitCode: 1,
              stderr: "At least one endpoint must remain configured.",
            };
          }
          await writeConfig({ ...config, endpoints: remaining });
          return reply({ removed: targetId }, `Removed endpoint ${targetId}.`);
        }

        case "clear-allowlists": {
          const config = await readConfig();
          const cleared = Object.entries(config.agents)
            .filter(([, override]) => (override.models?.length ?? 0) > 0)
            .map(([agentId]) => agentId);
          if (cleared.length === 0) {
            return reply({ cleared: [] }, "No agent has an allowlist to clear.");
          }
          const saved = await writeConfig(clearAllModelAllowlists(config));
          return reply(
            { cleared, config: saved },
            `Cleared model allowlists for: ${cleared.join(", ")}. Run "bb local-models sync" to apply all running models.`,
          );
        }
      }

      return { exitCode: 1, stderr: usage };
    },
  });

  bb.onDispose(() => {
    bb.log.info("disposed");
  });
}
