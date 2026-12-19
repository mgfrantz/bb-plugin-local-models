---
name: local-models
description: "Inspect running local OpenAI-compatible models (default port 8000) and sync them across OpenCode, Pi, OMP, and Hermes agent configs."
---

# Local Models

Use `bb local-models` to inspect local OpenAI-compatible model servers (SGLang, vLLM, llama.cpp, LM Studio, Ollama) and sync the currently loaded model(s) across OpenCode, Pi, OMP, and Hermes in one command.

## Commands

- `bb local-models status [--json]` — probe all enabled endpoints and compare running models against OpenCode, Pi, OMP, and Hermes configs.
- `bb local-models sync [--agent <id>] [--endpoint <id>] [--model <id>] [--json]` — replace the model list under the URL-matched local provider in enabled agent configs (`opencode`, `pi`, `omp`, `hermes`); `--model` filters to specific models for this run.
- `bb local-models agent <id> [--enable|--disable] [--config-path <path>] [--models <id,id,...>|--all-models] [--json]` — configure an agent, including a persistent per-agent model allowlist.
- `bb local-models clear-allowlists [--json]` — clear every agent's model allowlist at once (config only; run `sync` to apply). The panel's **Clear all allowlists & sync** does both.
- `bb local-models endpoints [--json]` — list configured local endpoints.
- `bb local-models add-endpoint <url> [--name <name>] [--key <providerKey>] [--json]` — add another local endpoint (e.g. `http://127.0.0.1:1234/v1`).
- `bb local-models remove-endpoint <id> [--json]` — remove a configured endpoint.

## Behavior

- **URL-based provider matching**: updates whichever existing provider entry already points to the endpoint's base URL (treating `localhost` and `127.0.0.1` as equivalent), preserving custom provider keys and unrelated providers.
- **Replace mode**: replaces only the `models` entry under the matched local provider so stale models disappear when you swap local servers.
- **Harness adapters (SGLang multi-LoRA)**: adapters advertised with a `parent` are synced as `<parent>:<adapter>` (e.g. `Qwen/Qwen4-35B-A3B:pi`), the form SGLang requires — a bare adapter name silently runs the base model there.
- **Per-agent allowlists**: `config.agents[<id>].models` (editable in the panel's agent rows or via `bb local-models agent`) pins which models sync for that agent; the sync-state check respects the allowlist. Blank/empty means every running model syncs. Entries match the full discovered id or the bare name after `:` (e.g. `pi` for `Qwen/Qwen4-35B-A3B:pi`).
- **Config files**:
  - OpenCode: `~/.config/opencode/opencode.json`
  - Pi: `~/.pi/agent/models.json`
  - OMP: `~/.omp/agent/models.yml`
  - Hermes: `~/.hermes/config.yaml` (the `providers` entry whose `api`/`base_url` matches the endpoint; a renamed key keeps `model.provider` references valid)
