import { BUILT_IN_ADAPTERS } from "./adapters/registry.js";
import type { AgentConfigAdapter } from "./adapters/types.js";
import type {
  AgentStatus,
  ApplyAgentResult,
  ApplyInput,
  ConfiguredModelSummary,
  DiscoveredModel,
  EndpointAgentMatch,
  EndpointStatus,
  LocalModelsState,
  ModelOverrideInput,
  PluginConfig,
} from "./contract.js";
import { probeEndpoint, type ProbeOptions } from "./discovery.js";

export interface SyncCoordinatorOptions {
  adapters?: readonly AgentConfigAdapter[];
  probeOptions?: ProbeOptions;
}

function sameModelIdSet(
  configured: ConfiguredModelSummary[],
  running: DiscoveredModel[],
): boolean {
  if (configured.length !== running.length) return false;
  const configuredIds = new Set(configured.map((m) => m.id));
  for (const model of running) {
    if (!configuredIds.has(model.id)) return false;
  }
  return true;
}

function summarizeEndpointSync(
  endpointStatus: EndpointStatus,
  configured: ConfiguredModelSummary[],
  running: DiscoveredModel[],
  matchedProviderKey: string | undefined,
  effectiveProviderKey: string,
): { inSync: boolean; syncSummary: string } {
  if (!endpointStatus.endpoint.enabled) {
    return { inSync: true, syncSummary: "Endpoint disabled" };
  }
  if (!endpointStatus.online) {
    return { inSync: true, syncSummary: "Endpoint offline" };
  }
  if (running.length === 0) {
    // The endpoint serves models, but the per-agent allowlist filtered all of
    // them out. Stale configured models would otherwise be reported in-sync
    // and never flagged for the user to update the allowlist.
    if (endpointStatus.models.length > 0 && configured.length > 0) {
      const configuredIds = configured.map((m) => m.id);
      return {
        inSync: false,
        syncSummary: `Allowlist matches no running models; config has stale IDs: ${configuredIds.join(", ")}`,
      };
    }
    return { inSync: true, syncSummary: "No running models" };
  }

  const runningIds = running.map((m) => m.id);
  const configuredIds = configured.map((m) => m.id);
  const providerRenameNeeded =
    matchedProviderKey !== undefined &&
    matchedProviderKey !== effectiveProviderKey;

  if (sameModelIdSet(configured, running)) {
    if (providerRenameNeeded) {
      return {
        inSync: false,
        syncSummary: `Rename provider ${matchedProviderKey} → ${effectiveProviderKey}`,
      };
    }
    return {
      inSync: true,
      syncSummary: `In sync (${runningIds.join(", ")})`,
    };
  }

  if (configuredIds.length === 0) {
    return {
      inSync: false,
      syncSummary: `Missing ${runningIds.join(", ")}`,
    };
  }

  const modelDiff = `${configuredIds.join(", ")} → ${runningIds.join(", ")}`;
  return {
    inSync: false,
    syncSummary: providerRenameNeeded
      ? `${modelDiff} (provider ${matchedProviderKey} → ${effectiveProviderKey})`
      : modelDiff,
  };
}

/**
 * Per-agent model allowlist (config.agents[agentId].models). Empty or absent
 * means "sync every running model". Entries match either the full discovered
 * id (`Qwen/Qwen4-35B-A3B:pi`) or the bare adapter name (`pi`).
 */
export function resolveAgentModelAllowlist(
  config: PluginConfig,
  agentId: string,
): Set<string> {
  const models = config.agents[agentId]?.models ?? [];
  return new Set(
    models
      .map((entry) => entry.trim())
      .filter((entry) => entry !== ""),
  );
}

export function matchesModelAllowlist(
  modelId: string,
  allowlist: Set<string>,
): boolean {
  if (allowlist.size === 0) return true;
  if (allowlist.has(modelId)) return true;
  const bareId = modelId.slice(modelId.lastIndexOf(":") + 1);
  return allowlist.has(bareId);
}

/**
 * Return a config with every agent's model allowlist (`models`) removed,
 * preserving each override's other fields (enabled, configPath). Overrides
 * left with no fields are dropped, which is equivalent to the defaults.
 */
export function clearAllModelAllowlists(config: PluginConfig): PluginConfig {
  const agents: PluginConfig["agents"] = {};
  for (const [agentId, override] of Object.entries(config.agents)) {
    const { models: _models, ...rest } = override;
    if (Object.keys(rest).length > 0) agents[agentId] = rest;
  }
  return { ...config, agents };
}

function resolveAgentConfig(
  adapter: AgentConfigAdapter,
  config: PluginConfig,
): { enabled: boolean; configPath: string; defaultConfigPath: string } {
  const defaultConfigPath = adapter.defaultConfigPath();
  const override = config.agents[adapter.id];
  return {
    enabled: override?.enabled ?? true,
    configPath: override?.configPath?.trim() || defaultConfigPath,
    defaultConfigPath,
  };
}

export async function collectState(
  config: PluginConfig,
  options: SyncCoordinatorOptions = {},
): Promise<LocalModelsState> {
  const adapters = options.adapters ?? BUILT_IN_ADAPTERS;

  const endpointStatuses = await Promise.all(
    config.endpoints.map((endpoint) =>
      probeEndpoint(endpoint, config.modelDefaults, options.probeOptions),
    ),
  );

  const agents: AgentStatus[] = await Promise.all(
    adapters.map(async (adapter) => {
      const { enabled, configPath, defaultConfigPath } = resolveAgentConfig(
        adapter,
        config,
      );
      const readResult = await adapter.readState(configPath, config.endpoints);

      const agentAllowlist = resolveAgentModelAllowlist(config, adapter.id);
      const endpointMatches: EndpointAgentMatch[] = endpointStatuses.map(
        (epStatus) => {
          const read = readResult.byEndpoint.get(epStatus.endpoint.id);
          const configuredModels = read?.configuredModels ?? [];
          const effectiveProviderKey =
            read?.effectiveProviderKey ??
            (epStatus.endpoint.defaultProviderKey || "local-inference");
          const runningForAgent = epStatus.models.filter((model) =>
            matchesModelAllowlist(model.id, agentAllowlist),
          );
          const { inSync, syncSummary } = summarizeEndpointSync(
            epStatus,
            configuredModels,
            runningForAgent,
            read?.matchedProviderKey,
            effectiveProviderKey,
          );
          return {
            endpointId: epStatus.endpoint.id,
            endpointName: epStatus.endpoint.name,
            baseUrl: epStatus.endpoint.baseUrl,
            matchedProviderKey: read?.matchedProviderKey,
            effectiveProviderKey,
            configuredModels,
            inSync,
            syncSummary,
          };
        },
      );

      const onlineMatches = endpointMatches.filter((match) => {
        const ep = endpointStatuses.find(
          (candidate) => candidate.endpoint.id === match.endpointId,
        );
        return ep?.online && ep.models.length > 0;
      });

      const outOfSyncMatches = onlineMatches.filter((match) => !match.inSync);
      const inSync =
        readResult.error === undefined && outOfSyncMatches.length === 0;

      let syncSummary: string;
      if (readResult.error) {
        syncSummary = `Config error: ${readResult.error}`;
      } else if (onlineMatches.length === 0) {
        syncSummary = "No online models to compare";
      } else if (outOfSyncMatches.length === 0) {
        syncSummary = "Up to date";
      } else {
        syncSummary = outOfSyncMatches.map((m) => m.syncSummary).join("; ");
      }

      return {
        id: adapter.id,
        name: adapter.name,
        description: adapter.description,
        configPath,
        defaultConfigPath,
        exists: readResult.exists,
        enabled,
        inSync,
        syncSummary,
        error: readResult.error,
        endpointMatches,
      };
    }),
  );

  const outOfSyncCount = agents.filter(
    (agent) => agent.enabled && !agent.inSync,
  ).length;

  return {
    config,
    endpoints: endpointStatuses,
    agents,
    outOfSyncCount,
    checkedAt: new Date().toISOString(),
  };
}

function applyOverridesToModel(
  model: DiscoveredModel,
  overrideMap: Map<string, ModelOverrideInput>,
): DiscoveredModel {
  const override = overrideMap.get(model.id);
  if (!override) return model;
  return {
    ...model,
    displayName: override.displayName ?? model.displayName,
    contextWindow: override.contextWindow ?? model.contextWindow,
    maxTokens: override.maxTokens ?? model.maxTokens,
    reasoning: override.reasoning ?? model.reasoning,
    input: override.input ? [...override.input] : model.input,
    tools: override.tools ?? model.tools,
  };
}

export async function applyModelsToAgents(
  config: PluginConfig,
  input: ApplyInput,
  options: SyncCoordinatorOptions = {},
): Promise<{ results: ApplyAgentResult[]; state: LocalModelsState }> {
  const adapters = options.adapters ?? BUILT_IN_ADAPTERS;
  const currentState = await collectState(config, options);

  const endpointFilter =
    input.endpointIds && input.endpointIds.length > 0
      ? new Set(input.endpointIds)
      : null;
  const agentFilter =
    input.agentIds && input.agentIds.length > 0
      ? new Set(input.agentIds)
      : null;
  const modelFilter =
    input.modelIds && input.modelIds.length > 0
      ? new Set(input.modelIds)
      : null;
  const overrideMap = new Map<string, ModelOverrideInput>();
  for (const ov of input.modelOverrides ?? []) {
    overrideMap.set(ov.id, ov);
  }

  const targetEndpoints = currentState.endpoints.filter(
    (ep) =>
      ep.online &&
      ep.models.length > 0 &&
      (endpointFilter === null || endpointFilter.has(ep.endpoint.id)),
  );

  const targetAdapters = adapters.filter((adapter) => {
    const { enabled } = resolveAgentConfig(adapter, config);
    if (agentFilter !== null) return agentFilter.has(adapter.id);
    return enabled;
  });

  const results: ApplyAgentResult[] = [];

  for (const epStatus of targetEndpoints) {
    for (const adapter of targetAdapters) {
      const { configPath } = resolveAgentConfig(adapter, config);
      const agentAllowlist = resolveAgentModelAllowlist(config, adapter.id);
      const allowlistModels = epStatus.models.filter((m) =>
        matchesModelAllowlist(m.id, agentAllowlist),
      );
      const selectedModels = allowlistModels
        .filter(
          (m) =>
            modelFilter === null ||
            modelFilter.has(m.id) ||
            modelFilter.has(m.id.slice(m.id.lastIndexOf(":") + 1)),
        )
        .map((m) => applyOverridesToModel(m, overrideMap));

      if (selectedModels.length === 0) {
        let reason: string;
        let hint: string;
        let action: "clear-allowlist" | undefined;
        if (allowlistModels.length === 0) {
          const match = currentState.agents
            .find((agent) => agent.id === adapter.id)
            ?.endpointMatches.find((m) => m.endpointId === epStatus.endpoint.id);
          const staleIds = (match?.configuredModels ?? []).map((m) => m.id);
          const runningIds = epStatus.models.map((m) => m.id);
          reason =
            staleIds.length > 0
              ? `Allowlist matches no running models; config has stale IDs: ${staleIds.join(", ")}`
              : `Allowlist matches no running models (running: ${runningIds.join(", ")})`;
          hint = `In the panel, click "Clear allowlist & sync" (or clear this agent's Models field), or run "bb local-models agent ${adapter.id} --all-models". To pin running models: "bb local-models agent ${adapter.id} --models <id,...>".`;
          action = "clear-allowlist";
        } else {
          const allowedIds = allowlistModels.map((m) => m.id);
          const requestedIds = input.modelIds ?? [];
          reason = `Model filter matched no running models allowed for ${adapter.id} (allowed: ${allowedIds.join(", ")}; requested: ${requestedIds.join(", ")})`;
          hint = `Omit --model to sync all allowed models, or adjust this agent's Models field in the panel / "bb local-models agent ${adapter.id} --models <id,...>".`;
        }
        results.push({
          agentId: adapter.id,
          agentName: adapter.name,
          endpointId: epStatus.endpoint.id,
          endpointName: epStatus.endpoint.name,
          providerKey: epStatus.endpoint.defaultProviderKey || "local-inference",
          configPath,
          ok: false,
          status: "skipped",
          writtenModels: [],
          reason,
          hint,
          ...(action ? { action } : {}),
        });
        continue;
      }

      try {
        const writeResult = await adapter.applyModels(
          configPath,
          epStatus.endpoint,
          selectedModels,
        );
        results.push({
          agentId: adapter.id,
          agentName: adapter.name,
          endpointId: epStatus.endpoint.id,
          endpointName: epStatus.endpoint.name,
          providerKey: writeResult.providerKey,
          configPath,
          ok: true,
          status: "applied",
          writtenModels: writeResult.writtenModels,
        });
      } catch (error) {
        results.push({
          agentId: adapter.id,
          agentName: adapter.name,
          endpointId: epStatus.endpoint.id,
          endpointName: epStatus.endpoint.name,
          providerKey: epStatus.endpoint.defaultProviderKey || "local",
          configPath,
          ok: false,
          status: "failed",
          writtenModels: [],
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  const nextState = await collectState(config, options);
  return { results, state: nextState };
}
