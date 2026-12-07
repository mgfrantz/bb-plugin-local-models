import { mkdir, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import type {
  ConfiguredModelSummary,
  DiscoveredModel,
  EndpointConfig,
} from "../contract.js";

export interface AdapterEndpointRead {
  endpointId: string;
  matchedProviderKey?: string;
  effectiveProviderKey: string;
  configuredModels: ConfiguredModelSummary[];
}

export interface AdapterReadResult {
  exists: boolean;
  error?: string;
  byEndpoint: Map<string, AdapterEndpointRead>;
}

export interface AdapterWriteResult {
  providerKey: string;
  writtenModels: string[];
}

/**
 * Contract for any agent config adapter.
 *
 * Adding a new coding agent requires implementing this interface in its own
 * file under `src/adapters/` and registering it in `src/adapters/registry.ts`.
 */
export interface AgentConfigAdapter {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  defaultConfigPath(): string;
  readState(
    configPath: string,
    endpoints: EndpointConfig[],
  ): Promise<AdapterReadResult>;
  applyModels(
    configPath: string,
    endpoint: EndpointConfig,
    models: DiscoveredModel[],
  ): Promise<AdapterWriteResult>;
}

export function expandHomePath(filePath: string): string {
  if (filePath === "~") return homedir();
  if (filePath.startsWith("~/")) {
    return join(homedir(), filePath.slice(2));
  }
  return filePath;
}

export function isNotFoundError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

/**
 * Write a config file atomically (temp file in same directory + rename)
 * so an interrupted write never leaves a half-written agent config.
 */
export async function writeFileAtomic(
  filePath: string,
  content: string,
): Promise<void> {
  const dir = dirname(filePath);
  await mkdir(dir, { recursive: true });
  const tempPath = join(dir, `.local-models-${randomUUID().slice(0, 8)}.tmp`);
  await writeFile(tempPath, content, "utf8");
  await rename(tempPath, filePath);
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function readOptionalNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : undefined;
}
