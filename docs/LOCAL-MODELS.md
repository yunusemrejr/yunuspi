# Local and self-hosted models

YunusPi works with models served by LM Studio, Ollama, llama.cpp and any OpenAI-compatible or Anthropic-compatible endpoint (vLLM, SGLang, LocalAI, Jan, TabbyAPI, KoboldCpp, an MLX server, a hosted gateway and others), on this computer, on your network or on a host you rent.

## Found without setup

On every start and whenever model lists refresh, YunusPi looks for LM Studio and Ollama on this computer, the same way it lists a cloud provider's models:

| Provider id | Server | Found from |
| --- | --- | --- |
| `lmstudio` | LM Studio | `~/.lmstudio` (or the folder `~/.lmstudio-home-pointer` names), its `lms` command, the server port in LM Studio's own settings (1234 by default) |
| `ollama-local` | Ollama | the `ollama` command (PATH, snap, Homebrew, the macOS app, the Windows installer), `OLLAMA_HOST` when it is on this computer, the models folder (`OLLAMA_MODELS`, `~/.ollama/models`, the Linux service and snap folders) |

Every model you have downloaded is listed, whether it is loaded or not. When the server is running, the list comes from the server; when it is not, from the files on disk, and the model's name says `LM Studio not running` or `Ollama not running`.

YunusPi never starts a server by itself. Start it from Settings > Local models (Start), from the note at the top of the model picker, or with `/local-models start lmstudio` or `/local-models start ollama-local`. Where Ollama runs as a system service (the Linux snap or a systemd unit), starting it needs your password, so YunusPi shows the command to run instead.

A model is loaded only when you send a prompt to a model you picked:

- **LM Studio** loads a model that is not loaded yet with the context YunusPi registered for it, through LM Studio's own load call, before the first request. Left to itself, LM Studio would load it with its default context (often 4,096 tokens). A model you loaded yourself is used as it is; if its context is below 32,768 tokens YunusPi says so and leaves it loaded.
- **Ollama** is spoken to through its native chat API, and every request carries the context length (`num_ctx`). Ollama's OpenAI-compatible endpoint cannot set it and cuts a longer prompt silently at the server's default.

Both servers refuse a load that does not fit in memory, and YunusPi shows their message.

## Context length

Each model gets the context below, never more than the model supports:

| Server | Context |
| --- | --- |
| LM Studio, model loaded | the context it was loaded with |
| LM Studio, not loaded | the smaller of the model's maximum and 65,536 tokens |
| Ollama | the smaller of the model's maximum (from `/api/show`) and 65,536 tokens |
| llama.cpp | `/props` (`n_ctx`), otherwise `contextWindow` |
| OpenAI-compatible | `max_model_len` of the row (what vLLM serves), otherwise `contextWindow` |
| Anthropic-compatible | `contextWindow` of the server or of the model entry |

A `contextWindow` set on a server or a model replaces the 65,536 default for LM Studio and Ollama (higher needs more memory), and for the other kinds it can only lower what the server reports. A model with no known context is left out, and `/local-models` says to set `contextWindow`.

A YunusPi request starts with about 12,000 to 16,000 tokens of instructions and tool definitions, and compaction reserves 16,384 tokens for its summary and the reply. A model with less than 32,768 tokens of context stays in the list with `too small for YunusPi` in its name. 64,000 tokens or more is comfortable.

## Add a server or endpoint

Every model picker in the desktop app has **Add a local server or endpoint**: the main model picker opens the form in place, and each Team picker opens Settings > Local models at the form. Test asks the server without saving; Add saves it, and its models appear in every picker. In any session:

```
/local-models add openai http://gpu-box.example:8000/v1 box-vllm --name "vLLM on box" --context 32768
/local-models add ollama http://ollama-box.example:11434
/local-models add anthropic https://api.example.com/anthropic gateway --context 200000
/local-models add llamacpp http://127.0.0.1:8080
/local-models remove box-vllm
/local-models start lmstudio
/local-models auto off
/local-models
```

`add <kind> <url> [id]` takes one of five kinds: `lmstudio`, `ollama`, `llamacpp`, `openai` (any OpenAI-compatible server) or `anthropic` (any server speaking the Anthropic Messages API). Without an id, one is made from the kind and the address. `/local-models` with no arguments shows what was found on this computer and asks every server for its models and their context.

The same thing in `settings.json` in the agent folder (`~/.pi/agent`):

```json
{
  "localModels": {
    "autoDetect": true,
    "servers": [
      {
        "id": "box-vllm",
        "name": "vLLM on box",
        "kind": "openai",
        "baseUrl": "http://gpu-box.example:8000/v1",
        "contextWindow": 32768,
        "maxTokens": 8192,
        "vision": false,
        "reasoning": false,
        "enabled": true
      },
      {
        "id": "gateway",
        "kind": "anthropic",
        "baseUrl": "https://api.example.com/anthropic",
        "models": ["model-a", { "id": "model-b", "contextWindow": 128000, "vision": true }]
      }
    ]
  }
}
```

| Field | Meaning |
| --- | --- |
| `id` | Provider id, 1 to 40 lowercase letters, digits or dashes. It cannot be the id of a provider YunusPi already has. Reusing `lmstudio` or `ollama-local` replaces the server found on this computer. |
| `kind` | `lmstudio`, `ollama`, `llamacpp`, `openai` or `anthropic`. |
| `baseUrl` | `http` or `https` address of the server, on any host. No user name, password, query or fragment. For `openai` it is the API base (`…/v1`); `/v1` is added when the path is empty. |
| `contextWindow` | Context length in tokens, see above. |
| `maxTokens`, `vision`, `reasoning` | Apply to every model of the server. |
| `models` | Up to 64 model ids (text, or an object with `id` and optionally `name`, `contextWindow`, `maxTokens`, `vision`, `reasoning`) for a server without a model list, or to add ids its list lacks. |
| `enabled` | `false` keeps the entry but stops asking the server. |
| `autoDetect` | `false` stops looking for LM Studio and Ollama on this computer. |

Only the global `settings.json` is read, never a project's. An entry that is not valid is left out and `/local-models` says why.

The last model list of each server is kept in `local-models-cache.json` in the agent folder, so a model you chose is still there when YunusPi starts before the server answers.

## What YunusPi reads

| Kind | Model list |
| --- | --- |
| `lmstudio` | `/api/v1/models` (`/api/v0/models` on older versions): every downloaded model; `lms ls --json` when the server is not running |
| `ollama` | `/api/tags` for the installed models and `/api/show` for each one's context and abilities (tools, thinking, vision); the manifests folder when the server is not running |
| `llamacpp` | `/v1/models` |
| `openai` | `/v1/models` |
| `anthropic` | `/v1/models` where the server has it, and the `models` you list |

Embedding, reranking, speech and similar models are not listed. A model the server says was not trained for tool use is listed with `tool use untrained` in its name.

## Keys

Keys are never stored in `settings.json`. Enter one in the form, or use `/login <id>` (for example `/login box-vllm`); it is saved in `auth.json` under the server's id and sent to whichever server currently has that id. A `models.json` provider of the same id may also hold `apiKey`, `headers`, `compat` and `modelOverrides`, as before; `modelOverrides` win over everything else for that model.

The model list is read with the same `headers` the provider sends. A header value may be text, `$NAME` or `${NAME}` (an environment variable) or `$$` for a dollar sign. A value that starts with `!` is a command; it runs for chat requests but not for reading the model list, so use an environment variable for a server that needs such a header.

## Network use

A configured server may be on the LAN or on the internet. Prefer `https` for anything beyond your own network, because the key is sent with every request and `http` does not encrypt it. Redirects are refused, so a key is never forwarded to another address. The model list is read with a 5 second timeout (2 seconds for this computer) and at most 2 MB. Addresses in `169.254.0.0/16` are refused. The servers found on this computer are only ever asked on this computer.

## Turn it off

`/local-models auto off` (or the switch in Settings > Local models) stops looking for LM Studio and Ollama. `PI_LOCAL_MODELS=off` in the environment turns off every local server, and `PI_OFFLINE=1` stops all model-list requests.
