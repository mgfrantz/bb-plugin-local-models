# bb-plugin-local-models

Discover running local OpenAI-compatible models (default `http://127.0.0.1:8000/v1`) and sync them across **OpenCode**, **Pi**, **OMP**, and **Hermes** configs in a single click from BB's left sidebar or via CLI.

## Features

- **Left sidebar panel (`Local Models`)**: Inspect running models across one or more configurable local endpoints (SGLang, vLLM, llama.cpp, LM Studio, Ollama, etc.) and sync all enabled agents with one click.
- **Out-of-sync badge**: Highlights when any enabled agent config still points to a stale model.
- **Non-destructive URL matching**: Automatically finds whichever provider entry in each agent config already points to your endpoint URL (e.g. `tensorfold` in OpenCode, `qwen-local` in Pi/OMP, `vllm` in Hermes) and replaces only that provider's `models` list. All other providers, policies, and schemas are preserved. In Hermes, a renamed provider key also keeps `model.provider` references (`custom:vllm` → `custom:local-inference`) pointing at the same provider.
- **Atomic writes**: Config files are written via temp file + rename so configs are never half-written.
- **Harness adapter routing (SGLang multi-LoRA)**: SGLang advertises each loaded LoRA adapter with a `parent` link; Local Models rewrites those to the request form SGLang requires (`Qwen/Qwen4-35B-A3B:opencode`), because a bare adapter name silently runs the base model there.
- **Per-agent model allowlists**: Pin each agent to specific models (e.g. its own harness adapter) via the panel's agent rows, `bb local-models agent <id> --models <id,id,...>`, or `bb local-models sync --model <id>` for one-off filters. Allowlisted agents stay "in sync" while other models run. If a pinned allowlist matches no running models, sync reports the pair as skipped (with stale config IDs and a hint) instead of silently succeeding; clear it with `bb local-models agent <id> --all-models`, the panel's **Clear allowlist & sync** button, or **Clear all allowlists & sync** / `bb local-models clear-allowlists` for every agent at once.
- **Per-model overrides & defaults**: Automatically picks up `max_model_len` / `context_length` / `meta.n_ctx_train` from `/v1/models`, with inline tuning for display name, context window, max output tokens, reasoning, vision, and tool calling.
- **LM Studio enrichment**: LM Studio's OpenAI-compatible `/v1/models` carries no context metadata, so the probe also consults LM Studio's native `/api/v0/models` endpoint to fill in `loaded_context_length` / `max_context_length` and skip embedding models.
- **CLI**: `bb local-models status`, `bb local-models sync`, `bb local-models endpoints`, `bb local-models add-endpoint`, `bb local-models remove-endpoint`, `bb local-models clear-allowlists`.

## Installation

```sh
bb plugin install https://github.com/mgfrantz/bb-plugin-local-models
```

Or with semver tracking:

```sh
bb plugin install git:https://github.com/mgfrantz/bb-plugin-local-models.git@^0.1.0
```

## Adding Another Agent Adapter

Adapters live in `src/adapters/` and implement `AgentConfigAdapter` from `src/adapters/types.ts`:

1. Create `src/adapters/<agent>.ts` implementing `id`, `name`, `description`, `defaultConfigPath()`, `readState()`, and `applyModels()`.
2. Register the adapter in `src/adapters/registry.ts`.

## Development

```sh
npm run typecheck
npm test
npm run build
```
