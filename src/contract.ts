import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const modalitySchema = z.enum(["text", "image"]);
export type Modality = z.infer<typeof modalitySchema>;

export const endpointConfigSchema = z.object({
  id: z.string().trim().min(1).max(64),
  name: z.string().trim().min(1).max(80),
  baseUrl: z.string().trim().min(1).max(256),
  apiKey: z.string().max(256).optional(),
  defaultProviderKey: z.string().trim().min(1).max(64).default("local-inference"),
  enabled: z.boolean().default(true),
});
export type EndpointConfig = z.infer<typeof endpointConfigSchema>;

export const modelDefaultsSchema = z.object({
  reasoning: z.boolean().default(true),
  input: z.array(modalitySchema).min(1).default(["text", "image"]),
  tools: z.boolean().default(true),
  defaultContextWindow: z.number().int().min(1024).max(4_194_304).default(65536),
  defaultMaxTokens: z.number().int().min(256).max(1_048_576).default(32768),
});
export type ModelDefaults = z.infer<typeof modelDefaultsSchema>;

export const agentConfigOverrideSchema = z.object({
  enabled: z.boolean().default(true),
  configPath: z.string().trim().min(1).max(512).optional(),
  /**
   * Allowlist of model ids to sync for this agent. Omit or leave empty to
   * sync every running model. Entries match either the full discovered id
   * (e.g. `Qwen/Qwen4-35B-A3B:pi`) or the bare adapter name (`pi`).
   */
  models: z.array(z.string().trim().min(1).max(256)).max(64).optional(),
});
export type AgentConfigOverride = z.infer<typeof agentConfigOverrideSchema>;

export const pluginConfigSchema = z.object({
  endpoints: z.array(endpointConfigSchema).min(1),
  modelDefaults: modelDefaultsSchema,
  agents: z.record(z.string(), agentConfigOverrideSchema).default({}),
});
export type PluginConfig = z.infer<typeof pluginConfigSchema>;

export const discoveredModelSchema = z.object({
  id: z.string(),
  displayName: z.string(),
  endpointId: z.string(),
  endpointName: z.string(),
  baseUrl: z.string(),
  ownedBy: z.string().optional(),
  contextWindow: z.number().int().positive(),
  maxTokens: z.number().int().positive(),
  reasoning: z.boolean(),
  input: z.array(modalitySchema),
  tools: z.boolean(),
  contextFromApi: z.boolean(),
});
export type DiscoveredModel = z.infer<typeof discoveredModelSchema>;

export const endpointStatusSchema = z.object({
  endpoint: endpointConfigSchema,
  online: z.boolean(),
  latencyMs: z.number().int().nonnegative().optional(),
  error: z.string().optional(),
  models: z.array(discoveredModelSchema),
});
export type EndpointStatus = z.infer<typeof endpointStatusSchema>;

export const configuredModelSummarySchema = z.object({
  id: z.string(),
  name: z.string().optional(),
  contextWindow: z.number().int().positive().optional(),
  maxTokens: z.number().int().positive().optional(),
  providerKey: z.string(),
  baseUrl: z.string().optional(),
});
export type ConfiguredModelSummary = z.infer<typeof configuredModelSummarySchema>;

export const endpointAgentMatchSchema = z.object({
  endpointId: z.string(),
  endpointName: z.string(),
  baseUrl: z.string(),
  matchedProviderKey: z.string().optional(),
  effectiveProviderKey: z.string(),
  configuredModels: z.array(configuredModelSummarySchema),
  inSync: z.boolean(),
  syncSummary: z.string(),
});
export type EndpointAgentMatch = z.infer<typeof endpointAgentMatchSchema>;

export const agentStatusSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  configPath: z.string(),
  defaultConfigPath: z.string(),
  exists: z.boolean(),
  enabled: z.boolean(),
  inSync: z.boolean(),
  syncSummary: z.string(),
  error: z.string().optional(),
  endpointMatches: z.array(endpointAgentMatchSchema),
});
export type AgentStatus = z.infer<typeof agentStatusSchema>;

export const stateResponseSchema = z.object({
  config: pluginConfigSchema,
  endpoints: z.array(endpointStatusSchema),
  agents: z.array(agentStatusSchema),
  outOfSyncCount: z.number().int().nonnegative(),
  checkedAt: z.string(),
});
export type LocalModelsState = z.infer<typeof stateResponseSchema>;

export const modelOverrideInputSchema = z.object({
  id: z.string().min(1),
  displayName: z.string().trim().min(1).max(160).optional(),
  contextWindow: z.number().int().min(1024).max(4_194_304).optional(),
  maxTokens: z.number().int().min(256).max(1_048_576).optional(),
  reasoning: z.boolean().optional(),
  input: z.array(modalitySchema).min(1).optional(),
  tools: z.boolean().optional(),
});
export type ModelOverrideInput = z.infer<typeof modelOverrideInputSchema>;

export const applyInputSchema = z.object({
  endpointIds: z.array(z.string().min(1)).optional(),
  agentIds: z.array(z.string().min(1)).optional(),
  modelIds: z.array(z.string().min(1)).optional(),
  modelOverrides: z.array(modelOverrideInputSchema).optional(),
});
export type ApplyInput = z.infer<typeof applyInputSchema>;

export const applyAgentStatusSchema = z.enum(["applied", "skipped", "failed"]);
export type ApplyAgentStatus = z.infer<typeof applyAgentStatusSchema>;

export const applyAgentResultSchema = z.object({
  agentId: z.string(),
  agentName: z.string(),
  endpointId: z.string(),
  endpointName: z.string(),
  providerKey: z.string(),
  configPath: z.string(),
  ok: z.boolean(),
  status: applyAgentStatusSchema,
  writtenModels: z.array(z.string()),
  error: z.string().optional(),
  reason: z.string().optional(),
  hint: z.string().optional(),
  action: z.enum(["clear-allowlist"]).optional(),
});
export type ApplyAgentResult = z.infer<typeof applyAgentResultSchema>;

export const applyResponseSchema = z.object({
  results: z.array(applyAgentResultSchema),
  state: stateResponseSchema,
});
export type ApplyResponse = z.infer<typeof applyResponseSchema>;

export const rpcContract = defineRpcContract({
  state_get: {
    input: z.null(),
    output: stateResponseSchema,
  },
  models_apply: {
    input: applyInputSchema,
    output: applyResponseSchema,
  },
  config_save: {
    input: pluginConfigSchema,
    output: stateResponseSchema,
  },
});

export const DEFAULT_PLUGIN_CONFIG: PluginConfig = {
  endpoints: [
    {
      id: "default-8000",
      name: "Local Inference",
      baseUrl: "http://127.0.0.1:8000/v1",
      apiKey: "local",
      defaultProviderKey: "local-inference",
      enabled: true,
    },
  ],
  modelDefaults: {
    reasoning: true,
    input: ["text", "image"],
    tools: true,
    defaultContextWindow: 65536,
    defaultMaxTokens: 32768,
  },
  agents: {},
};
