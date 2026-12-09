import { hermesAdapter } from "./hermes.js";
import { ompAdapter } from "./omp.js";
import { opencodeAdapter } from "./opencode.js";
import { piAdapter } from "./pi.js";
import type { AgentConfigAdapter } from "./types.js";

/**
 * Built-in agent config adapters.
 * To support a new coding agent, implement `AgentConfigAdapter` in a new file
 * under `src/adapters/` and append it here.
 */
export const BUILT_IN_ADAPTERS: readonly AgentConfigAdapter[] = [
  opencodeAdapter,
  piAdapter,
  ompAdapter,
  hermesAdapter,
];

export function getAdapter(id: string): AgentConfigAdapter | undefined {
  return BUILT_IN_ADAPTERS.find((adapter) => adapter.id === id);
}
