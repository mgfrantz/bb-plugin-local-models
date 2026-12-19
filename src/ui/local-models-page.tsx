import { useState } from "react";
import type { FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import type {
  ApplyAgentResult,
  DiscoveredModel,
  EndpointConfig,
  ModelOverrideInput,
  Modality,
} from "../../server";
import { useLocalModelsState } from "./use-local-models";

interface DraftModelOverride {
  displayName: string;
  contextWindow: string;
  maxTokens: string;
  reasoning: boolean;
  vision: boolean;
  tools: boolean;
}

function buildOverrideInputs(
  models: DiscoveredModel[],
  drafts: Record<string, DraftModelOverride>,
): ModelOverrideInput[] {
  const overrides: ModelOverrideInput[] = [];
  for (const model of models) {
    const draft = drafts[model.id];
    if (!draft) continue;
    const contextWindow = Number.parseInt(draft.contextWindow, 10);
    const maxTokens = Number.parseInt(draft.maxTokens, 10);
    const input: Modality[] = draft.vision ? ["text", "image"] : ["text"];
    overrides.push({
      id: model.id,
      displayName: draft.displayName.trim() || model.displayName,
      contextWindow:
        Number.isFinite(contextWindow) && contextWindow >= 1024
          ? contextWindow
          : model.contextWindow,
      maxTokens:
        Number.isFinite(maxTokens) && maxTokens >= 256
          ? maxTokens
          : model.maxTokens,
      reasoning: draft.reasoning,
      input,
      tools: draft.tools,
    });
  }
  return overrides;
}

export function LocalModelsHeaderControls() {
  const { state, loading, busy, refresh, applyModels } = useLocalModelsState();
  const hasRunningModels =
    state?.endpoints.some((ep) => ep.online && ep.models.length > 0) ?? false;
  const outOfSyncCount = state?.outOfSyncCount ?? 0;

  return (
    <div className="flex items-center gap-2">
      <Button
        variant="ghost"
        size="sm"
        disabled={loading || busy}
        onClick={() => void refresh()}
      >
        <Icon
          name="RotateCw"
          className={cn("size-3.5", loading && "animate-spin")}
        />
        Refresh
      </Button>
      <Button
        size="sm"
        disabled={busy || !hasRunningModels}
        onClick={() => void applyModels({})}
      >
        <Icon name="Zap" className="size-3.5" />
        {outOfSyncCount > 0
          ? `Sync All (${outOfSyncCount})`
          : "Sync All Agents"}
      </Button>
    </div>
  );
}

export function LocalModelsPage() {
  const { state, loading, busy, error, refresh, applyModels, saveConfig } =
    useLocalModelsState();
  const [lastResults, setLastResults] = useState<ApplyAgentResult[] | null>(
    null,
  );
  const [modelDrafts, setModelDrafts] = useState<
    Record<string, DraftModelOverride>
  >({});
  const [expandedModelId, setExpandedModelId] = useState<string | null>(null);
  const [showSettings, setShowSettings] = useState(false);

  // Add endpoint form state
  const [newEpName, setNewEpName] = useState("");
  const [newEpUrl, setNewEpUrl] = useState("");
  const [newEpProviderKey, setNewEpProviderKey] = useState("local-inference");
  const [newEpApiKey, setNewEpApiKey] = useState("local");

  const allRunningModels =
    state?.endpoints.flatMap((ep) => (ep.online ? ep.models : [])) ?? [];

  const getDraft = (model: DiscoveredModel): DraftModelOverride =>
    modelDrafts[model.id] ?? {
      displayName: model.displayName,
      contextWindow: String(model.contextWindow),
      maxTokens: String(model.maxTokens),
      reasoning: model.reasoning,
      vision: model.input.includes("image"),
      tools: model.tools,
    };

  const updateDraft = (
    model: DiscoveredModel,
    patch: Partial<DraftModelOverride>,
  ) => {
    setModelDrafts((prev) => ({
      ...prev,
      [model.id]: { ...getDraft(model), ...patch },
    }));
  };

  const handleApply = async (opts?: {
    agentIds?: string[];
    endpointIds?: string[];
  }) => {
    const modelOverrides = buildOverrideInputs(allRunningModels, modelDrafts);
    const res = await applyModels({
      agentIds: opts?.agentIds,
      endpointIds: opts?.endpointIds,
      modelOverrides: modelOverrides.length > 0 ? modelOverrides : undefined,
    });
    if (res) {
      setLastResults(res.results);
    }
  };

  const handleToggleAgent = async (agentId: string, enabled: boolean) => {
    if (!state) return;
    const prev = state.config.agents[agentId];
    await saveConfig({
      ...state.config,
      agents: {
        ...state.config.agents,
        [agentId]: {
          ...prev,
          enabled,
        },
      },
    });
  };

  const [agentModelDrafts, setAgentModelDrafts] = useState<
    Record<string, string>
  >({});

  const agentModelsValue = (agentId: string): string =>
    agentModelDrafts[agentId] ??
    (state?.config.agents[agentId]?.models?.join(", ") ?? "");

  const handleSaveAgentModels = async (agentId: string) => {
    if (!state || agentModelDrafts[agentId] === undefined) return;
    const raw = agentModelDrafts[agentId]!;
    setAgentModelDrafts((prev) => {
      const next = { ...prev };
      delete next[agentId];
      return next;
    });
    const models = raw
      .split(",")
      .map((entry) => entry.trim())
      .filter((entry) => entry !== "");
    await saveConfig({
      ...state.config,
      agents: {
        ...state.config.agents,
        [agentId]: {
          ...state.config.agents[agentId],
          models: models.length > 0 ? models : undefined,
        },
      },
    });
  };

  const handleClearAgentAllowlist = async (agentId: string) => {
    if (!state) return;
    setAgentModelDrafts((prev) => {
      const next = { ...prev };
      delete next[agentId];
      return next;
    });
    const saved = await saveConfig({
      ...state.config,
      agents: {
        ...state.config.agents,
        [agentId]: {
          ...state.config.agents[agentId],
          models: undefined,
        },
      },
    });
    if (saved) {
      await handleApply({ agentIds: [agentId] });
    }
  };

  // Clear every agent's allowlist in one config save, then sync all enabled
  // agents (handleApply({}) targets enabled agents only). Unlike the
  // per-agent button, disabled agents still lose their pin, so they get
  // every running model when re-enabled and synced.
  const handleClearAllAllowlists = async () => {
    if (!state) return;
    setAgentModelDrafts({});
    const agents: Record<string, typeof state.config.agents[string]> = {};
    for (const [agentId, override] of Object.entries(state.config.agents)) {
      const { models: _models, ...rest } = override;
      if (Object.keys(rest).length > 0) agents[agentId] = rest;
    }
    const saved = await saveConfig({ ...state.config, agents });
    if (saved) {
      await handleApply({});
    }
  };

  const handleAddEndpoint = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!state || !newEpUrl.trim()) return;
    const id = `ep-${Date.now().toString(36)}`;
    const nextEndpoint: EndpointConfig = {
      id,
      name: newEpName.trim() || newEpUrl.trim(),
      baseUrl: newEpUrl.trim(),
      apiKey: newEpApiKey.trim() || undefined,
      defaultProviderKey: newEpProviderKey.trim() || "local",
      enabled: true,
    };
    const saved = await saveConfig({
      ...state.config,
      endpoints: [...state.config.endpoints, nextEndpoint],
    });
    if (saved) {
      setNewEpName("");
      setNewEpUrl("");
      setNewEpProviderKey("local-inference");
    }
  };

  const handleToggleEndpoint = async (endpointId: string, enabled: boolean) => {
    if (!state) return;
    await saveConfig({
      ...state.config,
      endpoints: state.config.endpoints.map((ep) =>
        ep.id === endpointId ? { ...ep, enabled } : ep,
      ),
    });
  };

  const handleRemoveEndpoint = async (endpointId: string) => {
    if (!state || state.config.endpoints.length <= 1) return;
    await saveConfig({
      ...state.config,
      endpoints: state.config.endpoints.filter((ep) => ep.id !== endpointId),
    });
  };

  const handleUpdateDefaults = async (
    patch: Partial<NonNullable<typeof state>["config"]["modelDefaults"]>,
  ) => {
    if (!state) return;
    await saveConfig({
      ...state.config,
      modelDefaults: {
        ...state.config.modelDefaults,
        ...patch,
      },
    });
  };

  const onlineEndpoints = state?.endpoints.filter((ep) => ep.online) ?? [];
  const enabledAgentNames =
    state?.agents.filter((a) => a.enabled).map((a) => a.name) ?? [];
  // An empty `models` array means "all models", same as no allowlist.
  const allowlistedAgentCount = Object.values(state?.config.agents ?? {}).filter(
    (override) => (override.models?.length ?? 0) > 0,
  ).length;

  return (
    <div className="h-full min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto box-border flex w-full max-w-4xl flex-col gap-5 px-4 pb-8 pt-4 md:px-6">
        {/* Top status & single-action bar */}
        <Card>
          <CardHeader className="pb-3">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <CardTitle className="flex items-center gap-2 text-base">
                  <Icon name="local-models/chip" className="size-4 text-muted-foreground" />
                  Running Local Models
                </CardTitle>
                <CardDescription className="mt-1">
                  {state === null
                    ? "Probing local endpoints…"
                    : allRunningModels.length > 0
                      ? `${allRunningModels.length} running model${allRunningModels.length === 1 ? "" : "s"} across ${onlineEndpoints.length} online endpoint${onlineEndpoints.length === 1 ? "" : "s"}.`
                      : "No running local models detected on configured endpoints."}
                </CardDescription>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  disabled={loading || busy}
                  onClick={() => void refresh()}
                >
                  <Icon
                    name="RotateCw"
                    className={cn("size-3.5", loading && "animate-spin")}
                  />
                  Refresh
                </Button>
                <Button
                  size="sm"
                  disabled={
                    busy ||
                    allRunningModels.length === 0 ||
                    enabledAgentNames.length === 0
                  }
                  onClick={() => void handleApply()}
                >
                  <Icon name="Zap" className="size-3.5" />
                  {state && state.outOfSyncCount > 0
                    ? `Apply to ${enabledAgentNames.join(", ")}`
                    : `Re-apply to ${enabledAgentNames.join(", ") || "Agents"}`}
                </Button>
              </div>
            </div>
          </CardHeader>

          <CardContent className="space-y-3">
            {error && (
              <div
                role="alert"
                className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive"
              >
                {error}
              </div>
            )}

            {lastResults && lastResults.length > 0 && (
              <div
                role="status"
                className={cn(
                  "rounded-md border px-3 py-2 text-xs",
                  lastResults.some((res) => res.status === "skipped")
                    ? "border-amber-500/40 bg-amber-500/10"
                    : "border-border bg-muted/40",
                )}
              >
                <div className="flex items-center justify-between gap-2 font-medium text-foreground">
                  <span>
                    Last sync results:{" "}
                    {lastResults.filter((res) => res.status === "applied").length}{" "}
                    applied,{" "}
                    {lastResults.filter((res) => res.status === "skipped").length}{" "}
                    skipped,{" "}
                    {lastResults.filter((res) => res.status === "failed").length}{" "}
                    failed
                  </span>
                  <button
                    type="button"
                    className="text-muted-foreground hover:text-foreground"
                    onClick={() => setLastResults(null)}
                  >
                    Dismiss
                  </button>
                </div>
                <ul className="mt-1.5 space-y-1.5 text-muted-foreground">
                  {lastResults.map((res) => (
                    <li
                      key={`${res.endpointId}-${res.agentId}`}
                      className="flex items-start gap-2"
                    >
                      <Icon
                        name={res.status === "applied" ? "Check" : "AlertCircle"}
                        className={cn(
                          "mt-0.5 size-3.5 shrink-0",
                          res.status === "applied"
                            ? "text-emerald-500"
                            : res.status === "skipped"
                              ? "text-amber-500"
                              : "text-destructive",
                        )}
                      />
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                          <span className="font-medium text-foreground">
                            {res.agentName}
                          </span>
                          <span className="font-mono text-[11px]">
                            ({res.providerKey})
                          </span>
                          {res.status === "skipped" && (
                            <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide text-amber-600 dark:text-amber-400">
                              skipped
                            </span>
                          )}
                          {res.status === "applied" ? (
                            <span className="truncate">
                              → {res.writtenModels.join(", ")}
                            </span>
                          ) : res.status === "skipped" ? (
                            <span className="text-amber-700 dark:text-amber-300">
                              {res.reason}
                            </span>
                          ) : (
                            <span className="text-destructive">{res.error}</span>
                          )}
                        </div>
                        {res.hint && (
                          <div className="mt-0.5 text-[11px] text-muted-foreground">
                            {res.hint}
                          </div>
                        )}
                        {res.action === "clear-allowlist" && (
                          <Button
                            variant="outline"
                            size="sm"
                            className="mt-1 h-6 px-2 text-[11px]"
                            disabled={
                              busy ||
                              allRunningModels.length === 0 ||
                              !state?.agents.find((a) => a.id === res.agentId)
                                ?.enabled
                            }
                            onClick={() =>
                              void handleClearAgentAllowlist(res.agentId)
                            }
                          >
                            Clear allowlist &amp; sync {res.agentName}
                          </Button>
                        )}
                      </div>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {state === null ? (
              <div className="rounded-lg border border-dashed border-border px-4 py-6 text-center text-sm text-muted-foreground">
                Checking local model servers…
              </div>
            ) : (
              <div className="space-y-3">
                {state.endpoints.map((epStatus) => (
                  <div
                    key={epStatus.endpoint.id}
                    className="rounded-lg border border-border bg-background/60 p-3"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-2">
                        <span
                          className={cn(
                            "size-2 shrink-0 rounded-full",
                            epStatus.online
                              ? "bg-emerald-500"
                              : epStatus.endpoint.enabled
                                ? "bg-amber-500/70"
                                : "bg-muted-foreground/40",
                          )}
                        />
                        <span className="font-medium text-sm text-foreground">
                          {epStatus.endpoint.name}
                        </span>
                        <code className="truncate rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">
                          {epStatus.endpoint.baseUrl}
                        </code>
                        {epStatus.online && epStatus.latencyMs !== undefined && (
                          <span className="text-xs text-muted-foreground">
                            {epStatus.latencyMs}ms
                          </span>
                        )}
                      </div>
                      {epStatus.online &&
                        epStatus.models.length > 0 &&
                        state.endpoints.length > 1 && (
                          <Button
                            variant="outline"
                            size="sm"
                            disabled={busy}
                            onClick={() =>
                              void handleApply({
                                endpointIds: [epStatus.endpoint.id],
                              })
                            }
                          >
                            Apply endpoint
                          </Button>
                        )}
                    </div>

                    {!epStatus.online ? (
                      <p className="mt-2 text-xs text-muted-foreground">
                        Offline — {epStatus.error ?? "could not connect"}
                      </p>
                    ) : epStatus.models.length === 0 ? (
                      <p className="mt-2 text-xs text-muted-foreground">
                        Server responded, but no models are currently loaded.
                      </p>
                    ) : (
                      <ul className="mt-2.5 divide-y divide-border rounded-md border border-border bg-card">
                        {epStatus.models.map((model) => {
                          const draft = getDraft(model);
                          const isExpanded = expandedModelId === model.id;
                          return (
                            <li key={model.id} className="p-2.5">
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <div className="min-w-0">
                                  <div className="flex flex-wrap items-center gap-2">
                                    <span className="font-mono text-sm font-medium text-foreground">
                                      {model.id}
                                    </span>
                                    {model.ownedBy && (
                                      <span className="rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">
                                        {model.ownedBy}
                                      </span>
                                    )}
                                  </div>
                                  <div className="mt-0.5 flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
                                    <span>
                                      Context:{" "}
                                      <strong className="font-mono text-foreground">
                                        {Number(
                                          draft.contextWindow ||
                                            model.contextWindow,
                                        ).toLocaleString()}
                                      </strong>
                                      {model.contextFromApi ? "" : " (default)"}
                                    </span>
                                    <span>
                                      Max output:{" "}
                                      <strong className="font-mono text-foreground">
                                        {Number(
                                          draft.maxTokens || model.maxTokens,
                                        ).toLocaleString()}
                                      </strong>
                                    </span>
                                    <span>
                                      {draft.reasoning
                                        ? "Reasoning"
                                        : "Non-reasoning"}
                                      {draft.vision ? " · Vision" : ""}
                                    </span>
                                  </div>
                                </div>
                                <Button
                                  variant="ghost"
                                  size="sm"
                                  onClick={() =>
                                    setExpandedModelId(
                                      isExpanded ? null : model.id,
                                    )
                                  }
                                >
                                  <Icon
                                    name="SlidersHorizontal"
                                    className="size-3.5"
                                  />
                                  {isExpanded ? "Done" : "Tune"}
                                </Button>
                              </div>

                              {isExpanded && (
                                <div className="mt-3 grid grid-cols-1 gap-3 border-t border-border pt-3 sm:grid-cols-3">
                                  <label className="space-y-1 text-xs">
                                    <span className="text-muted-foreground">
                                      Display name
                                    </span>
                                    <Input
                                      value={draft.displayName}
                                      onChange={(e) =>
                                        updateDraft(model, {
                                          displayName: e.target.value,
                                        })
                                      }
                                    />
                                  </label>
                                  <label className="space-y-1 text-xs">
                                    <span className="text-muted-foreground">
                                      Context window
                                    </span>
                                    <Input
                                      type="number"
                                      min={1024}
                                      value={draft.contextWindow}
                                      onChange={(e) =>
                                        updateDraft(model, {
                                          contextWindow: e.target.value,
                                        })
                                      }
                                    />
                                  </label>
                                  <label className="space-y-1 text-xs">
                                    <span className="text-muted-foreground">
                                      Max output tokens
                                    </span>
                                    <Input
                                      type="number"
                                      min={256}
                                      value={draft.maxTokens}
                                      onChange={(e) =>
                                        updateDraft(model, {
                                          maxTokens: e.target.value,
                                        })
                                      }
                                    />
                                  </label>
                                  <div className="flex flex-wrap items-center gap-4 sm:col-span-3">
                                    <label className="flex items-center gap-2 text-xs">
                                      <Checkbox
                                        checked={draft.reasoning}
                                        onCheckedChange={(checked) =>
                                          updateDraft(model, {
                                            reasoning: checked === true,
                                          })
                                        }
                                      />
                                      Reasoning
                                    </label>
                                    <label className="flex items-center gap-2 text-xs">
                                      <Checkbox
                                        checked={draft.vision}
                                        onCheckedChange={(checked) =>
                                          updateDraft(model, {
                                            vision: checked === true,
                                          })
                                        }
                                      />
                                      Image input (vision)
                                    </label>
                                    <label className="flex items-center gap-2 text-xs">
                                      <Checkbox
                                        checked={draft.tools}
                                        onCheckedChange={(checked) =>
                                          updateDraft(model, {
                                            tools: checked === true,
                                          })
                                        }
                                      />
                                      Tool calling
                                    </label>
                                  </div>
                                </div>
                              )}
                            </li>
                          );
                        })}
                      </ul>
                    )}
                  </div>
                ))}
              </div>
            )}
          </CardContent>
        </Card>

        {/* Agent Configs Matrix */}
        {state && (
          <Card>
            <CardHeader className="pb-3">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <CardTitle className="text-base">Agent Configs</CardTitle>
                  <CardDescription>
                    Syncs running models under each endpoint&apos;s provider key
                    (default <code>local-inference</code>) and migrates any legacy
                    provider pointing to the same URL. An agent&apos;s{" "}
                    <strong>Models</strong> allowlist pins it to only the listed
                    models — full ID (<code>Qwen/Qwen4-35B-A3B:pi</code>) or bare
                    name after <code>:</code> (<code>pi</code>) — while a blank
                    field syncs every running model.
                  </CardDescription>
                </div>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={
                    busy ||
                    allowlistedAgentCount === 0 ||
                    allRunningModels.length === 0
                  }
                  onClick={() => void handleClearAllAllowlists()}
                >
                  <Icon name="Eraser" className="size-3.5" />
                  Clear all allowlists &amp; sync
                  {allowlistedAgentCount > 0 && ` (${allowlistedAgentCount})`}
                </Button>
              </div>
            </CardHeader>
            <CardContent className="space-y-2.5">
              {state.agents.map((agent) => (
                <div
                  key={agent.id}
                  className={cn(
                    "flex flex-col gap-2 rounded-lg border border-border p-3 sm:flex-row sm:items-center sm:justify-between",
                    !agent.enabled && "opacity-60",
                  )}
                >
                  <div className="flex min-w-0 items-start gap-3">
                    <Checkbox
                      className="mt-0.5"
                      checked={agent.enabled}
                      disabled={busy}
                      aria-label={`Include ${agent.name} in sync`}
                      onCheckedChange={(checked) =>
                        void handleToggleAgent(agent.id, checked === true)
                      }
                    />
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-medium text-sm text-foreground">
                          {agent.name}
                        </span>
                        <span
                          className={cn(
                            "rounded-full px-2 py-0.5 text-[11px] font-medium",
                            !agent.enabled
                              ? "bg-muted text-muted-foreground"
                              : agent.error
                                ? "bg-destructive/15 text-destructive"
                                : agent.inSync
                                  ? "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400"
                                  : "bg-amber-500/15 text-amber-600 dark:text-amber-400",
                          )}
                        >
                          {!agent.enabled
                            ? "Disabled"
                            : agent.error
                              ? "Error"
                              : agent.inSync
                                ? "In sync"
                                : "Out of sync"}
                        </span>
                        {!agent.exists && (
                          <span className="text-[11px] text-muted-foreground">
                            (will create file)
                          </span>
                        )}
                      </div>
                      <p className="truncate font-mono text-xs text-muted-foreground">
                        {agent.configPath}
                      </p>
                      <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
                        {agent.endpointMatches.map((match) => (
                          <span key={match.endpointId}>
                            provider{" "}
                            <code className="text-foreground">
                              {match.matchedProviderKey ??
                                `${match.effectiveProviderKey} (new)`}
                            </code>
                            : {match.syncSummary}
                          </span>
                        ))}
                      </div>
                      <div className="flex items-center gap-2">
                        <span className="shrink-0 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                          Models
                        </span>
                        <Input
                          className="h-7 flex-1 font-mono text-xs"
                          placeholder="All running models (comma-separated to pin, e.g. Qwen/Qwen4-35B-A3B:opencode)"
                          value={agentModelsValue(agent.id)}
                          disabled={busy || !agent.enabled}
                          onChange={(event) =>
                            setAgentModelDrafts((prev) => ({
                              ...prev,
                              [agent.id]: event.target.value,
                            }))
                          }
                          onBlur={() => void handleSaveAgentModels(agent.id)}
                          onKeyDown={(event) => {
                            if (event.key === "Enter") {
                              event.preventDefault();
                              void handleSaveAgentModels(agent.id);
                            }
                          }}
                        />
                        {(state.config.agents[agent.id]?.models?.length ?? 0) >
                          0 && (
                          <Button
                            variant="outline"
                            size="sm"
                            className="h-7 shrink-0 px-2 text-[11px]"
                            disabled={
                              busy ||
                              !agent.enabled ||
                              allRunningModels.length === 0
                            }
                            onClick={() =>
                              void handleClearAgentAllowlist(agent.id)
                            }
                          >
                            Clear allowlist &amp; sync
                          </Button>
                        )}
                      </div>
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center justify-end gap-2">
                    <Button
                      variant={agent.inSync ? "outline" : "default"}
                      size="sm"
                      disabled={
                        busy || !agent.enabled || allRunningModels.length === 0
                      }
                      onClick={() => void handleApply({ agentIds: [agent.id] })}
                    >
                      <Icon name="RotateCw" className="size-3.5" />
                      {agent.inSync ? "Re-sync" : "Sync"}
                    </Button>
                  </div>
                </div>
              ))}
            </CardContent>
          </Card>
        )}

        {/* Endpoints & Defaults Management */}
        {state && (
          <Card>
            <CardHeader className="pb-3">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <CardTitle className="text-base">
                    Endpoints & Defaults
                  </CardTitle>
                  <CardDescription>
                    Manage local OpenAI-compatible ports and default model
                    metadata.
                  </CardDescription>
                </div>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => setShowSettings((prev) => !prev)}
                >
                  <Icon
                    name={showSettings ? "ChevronUp" : "ChevronDown"}
                    className="size-4"
                  />
                  {showSettings ? "Hide" : "Configure"}
                </Button>
              </div>
            </CardHeader>

            {showSettings && (
              <CardContent className="space-y-5">
                <div className="space-y-2">
                  <h3 className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                    Configured Endpoints
                  </h3>
                  <ul className="divide-y divide-border rounded-md border border-border">
                    {state.config.endpoints.map((ep) => (
                      <li
                        key={ep.id}
                        className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-sm"
                      >
                        <div className="flex min-w-0 items-center gap-2.5">
                          <Checkbox
                            checked={ep.enabled}
                            disabled={busy}
                            aria-label={`Enable ${ep.name}`}
                            onCheckedChange={(checked) =>
                              void handleToggleEndpoint(ep.id, checked === true)
                            }
                          />
                          <span className="font-medium">{ep.name}</span>
                          <code className="truncate text-xs text-muted-foreground">
                            {ep.baseUrl}
                          </code>
                          <span className="text-xs text-muted-foreground">
                            fallback key:{" "}
                            <code>{ep.defaultProviderKey}</code>
                          </span>
                        </div>
                        <Button
                          variant="ghost"
                          size="icon"
                          className="size-7 text-muted-foreground hover:text-destructive"
                          disabled={busy || state.config.endpoints.length <= 1}
                          aria-label={`Remove ${ep.name}`}
                          onClick={() => void handleRemoveEndpoint(ep.id)}
                        >
                          <Icon name="Trash2" className="size-4" />
                        </Button>
                      </li>
                    ))}
                  </ul>

                  <form
                    onSubmit={handleAddEndpoint}
                    className="grid grid-cols-1 gap-2 pt-2 sm:grid-cols-12"
                  >
                    <Input
                      className="sm:col-span-3"
                      placeholder="Name (e.g. LM Studio)"
                      value={newEpName}
                      onChange={(e) => setNewEpName(e.target.value)}
                    />
                    <Input
                      className="sm:col-span-4"
                      placeholder="http://127.0.0.1:1234/v1"
                      value={newEpUrl}
                      onChange={(e) => setNewEpUrl(e.target.value)}
                    />
                    <Input
                      className="sm:col-span-2"
                      placeholder="Provider key"
                      value={newEpProviderKey}
                      onChange={(e) => setNewEpProviderKey(e.target.value)}
                    />
                    <Input
                      className="sm:col-span-2"
                      placeholder="API key"
                      value={newEpApiKey}
                      onChange={(e) => setNewEpApiKey(e.target.value)}
                    />
                    <Button
                      type="submit"
                      className="sm:col-span-1"
                      disabled={busy || !newEpUrl.trim()}
                    >
                      Add
                    </Button>
                  </form>
                </div>

                <div className="space-y-2 border-t border-border pt-4">
                  <h3 className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                    Default Model Metadata
                  </h3>
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <label className="space-y-1 text-xs">
                      <span className="text-muted-foreground">
                        Fallback context window (when API omits max_model_len)
                      </span>
                      <Input
                        type="number"
                        min={1024}
                        defaultValue={
                          state.config.modelDefaults.defaultContextWindow
                        }
                        onBlur={(e) => {
                          const val = Number.parseInt(e.target.value, 10);
                          if (
                            Number.isFinite(val) &&
                            val >= 1024 &&
                            val !==
                              state.config.modelDefaults.defaultContextWindow
                          ) {
                            void handleUpdateDefaults({
                              defaultContextWindow: val,
                            });
                          }
                        }}
                      />
                    </label>
                    <label className="space-y-1 text-xs">
                      <span className="text-muted-foreground">
                        Default max output tokens
                      </span>
                      <Input
                        type="number"
                        min={256}
                        defaultValue={
                          state.config.modelDefaults.defaultMaxTokens
                        }
                        onBlur={(e) => {
                          const val = Number.parseInt(e.target.value, 10);
                          if (
                            Number.isFinite(val) &&
                            val >= 256 &&
                            val !== state.config.modelDefaults.defaultMaxTokens
                          ) {
                            void handleUpdateDefaults({
                              defaultMaxTokens: val,
                            });
                          }
                        }}
                      />
                    </label>
                  </div>
                  <div className="flex flex-wrap items-center gap-5 pt-1 text-xs">
                    <label className="flex items-center gap-2">
                      <Checkbox
                        checked={state.config.modelDefaults.reasoning}
                        disabled={busy}
                        onCheckedChange={(checked) =>
                          void handleUpdateDefaults({
                            reasoning: checked === true,
                          })
                        }
                      />
                      Reasoning enabled by default
                    </label>
                    <label className="flex items-center gap-2">
                      <Checkbox
                        checked={state.config.modelDefaults.input.includes(
                          "image",
                        )}
                        disabled={busy}
                        onCheckedChange={(checked) =>
                          void handleUpdateDefaults({
                            input: checked === true ? ["text", "image"] : ["text"],
                          })
                        }
                      />
                      Image input (vision) by default
                    </label>
                    <label className="flex items-center gap-2">
                      <Checkbox
                        checked={state.config.modelDefaults.tools}
                        disabled={busy}
                        onCheckedChange={(checked) =>
                          void handleUpdateDefaults({
                            tools: checked === true,
                          })
                        }
                      />
                      Tool calling by default
                    </label>
                  </div>
                </div>
              </CardContent>
            )}
          </Card>
        )}
      </div>
    </div>
  );
}

export function LocalModelsSettingsSection() {
  const { state } = useLocalModelsState();
  return (
    <div className="space-y-2 text-sm text-muted-foreground">
      <p>
        Probes configured local OpenAI-compatible endpoints (default{" "}
        <code>http://127.0.0.1:8000/v1</code>) and syncs discovered models into{" "}
        <strong>OpenCode</strong>, <strong>Pi</strong>,{" "}
        <strong>OMP</strong>, and <strong>Hermes</strong>.
      </p>
      {state && (
        <p className="text-xs">
          Configured endpoints: {state.config.endpoints.length} · Enabled
          agents: {state.agents.filter((a) => a.enabled).length} of{" "}
          {state.agents.length} · Out of sync: {state.outOfSyncCount}
        </p>
      )}
    </div>
  );
}
