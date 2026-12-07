---
name: local-models
description: "Inspect running local OpenAI-compatible models (default port 8000) and sync them across OpenCode, Pi, and OMP agent configs."
---

# Local Models

Use `bb local-models` to inspect local OpenAI-compatible model servers (SGLang, vLLM, llama.cpp, LM Studio, Ollama) and sync the currently loaded model(s) across OpenCode, Pi, and OMP in one command.

## Commands

- `bb local-models status [--json]` — probe all enabled endpoints and compare running models against OpenCode, Pi, and OMP configs.
- `bb local-models sync [--agent <id>] [--endpoint <id>] [--json]` — replace the model list under the URL-matched local provider in enabled agent configs (`opencode`, `pi`, `omp`).
- `bb local-models endpoints [--json]` — list configured local endpoints.
- `bb local-models add-endpoint <url> [--name <name>] [--key <providerKey>] [--json]` — add another local endpoint (e.g. `http://127.0.0.1:1234/v1`).
- `bb local-models remove-endpoint <id> [--json]` — remove a configured endpoint.

## Behavior

- **URL-based provider matching**: updates whichever existing provider entry already points to the endpoint's base URL (treating `localhost` and `127.0.0.1` as equivalent), preserving custom provider keys and unrelated providers.
- **Replace mode**: replaces only the `models` entry under the matched local provider so stale models disappear when you swap local servers.
- **Config files**:
  - OpenCode: `~/.config/opencode/opencode.json`
  - Pi: `~/.pi/agent/models.json`
  - OMP: `~/.omp/agent/models.yml`
