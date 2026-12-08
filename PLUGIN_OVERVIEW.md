Keep your local LLM configs in sync across OpenCode, Pi, OMP, and Hermes without editing four different JSON and YAML files every time you swap models.

## What you get

- A **Local Models** panel in the left sidebar showing every running model discovered from your local OpenAI-compatible endpoints (defaulting to `http://127.0.0.1:8000/v1`), along with context window, backend, and latency.
- A live out-of-sync badge in the sidebar whenever an enabled agent config still points to a stale local model.
- Single-click sync to apply the currently running model(s) to OpenCode (`~/.config/opencode/opencode.json`), Pi (`~/.pi/agent/models.json`), OMP (`~/.omp/agent/models.yml`), and Hermes (`~/.hermes/config.yaml`) at once, or per agent — including per-agent model allowlists and SGLang multi-LoRA adapter routing (`<base>:<adapter>` request ids).
- Support for multiple configurable endpoints and ports (such as vLLM, SGLang, llama.cpp, LM Studio, or Ollama) plus optional per-model overrides for context window, max output tokens, reasoning, vision, and tool calling.
- Full CLI support via `bb local-models status`, `bb local-models sync`, `bb local-models endpoints`, `bb local-models add-endpoint`, and `bb local-models remove-endpoint`.

## How it works

Each configured endpoint is probed via its OpenAI-compatible `/v1/models` route. When you sync, Local Models matches any existing provider in each agent's config whose base URL points to that endpoint (treating `localhost` and `127.0.0.1` as equivalent), preserves your existing provider keys and unrelated providers, and atomically replaces the matched provider's model list so stale models disappear.

## Requirements

Requires a local OpenAI-compatible model server reachable from the BB host (for example SGLang, vLLM, llama.cpp, LM Studio, or Ollama). No external accounts or cloud services are required.
