# Local and self-hosted models

YunusPi can use a model served by LM Studio, Ollama, llama.cpp, or any OpenAI-compatible server (vLLM, SGLang, LocalAI, Jan, TabbyAPI, KoboldCpp, an MLX server and others), on this computer, on your network or on a host you rent.

YunusPi never starts a server, downloads a model, loads a model or sends work to a local model by itself. It only reads each server's model list, and a model is used when you pick it.

## Detected automatically

On start and when the model list refreshes, YunusPi asks two servers on this computer, and only on this computer:

| Provider id | Server | Address |
| --- | --- | --- |
| `lmstudio` | LM Studio | `http://127.0.0.1:1234` |
| `ollama-local` | Ollama | `http://127.0.0.1:11434` |

A server that is not running is skipped without an error. Both list only the models that are loaded.

## Add a server

In the desktop app, Settings > Local models lists LM Studio and Ollama as detected, every server you added with its models (a model that is too small for YunusPi is marked), and a form to test and add one. The same can be done in any session:

```
/local-models add openai http://gpu-box.example:8000/v1 box-vllm --name "vLLM on box" --context 32768
/local-models add ollama http://ollama-box.example:11434 --context 32768
/local-models add llamacpp http://127.0.0.1:8080
/local-models remove box-vllm
/local-models auto off
/local-models
```

`add <kind> <url> [id]` takes one of four kinds: `lmstudio`, `ollama`, `llamacpp`, or `openai` for any other OpenAI-compatible server. Without an id, one is made from the kind and the address. `/local-models` with no arguments asks every server and prints its models and their context. `refresh` reads the settings again.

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
      }
    ]
  }
}
```

| Field | Meaning |
| --- | --- |
| `id` | Provider id, 1 to 40 lowercase letters, digits or dashes. It cannot be the id of a provider YunusPi already has. Reusing `lmstudio` or `ollama-local` replaces the detected server of that name. |
| `kind` | `lmstudio`, `ollama`, `llamacpp` or `openai`. |
| `baseUrl` | `http` or `https` address of the server, on any host. No user name, password, query or fragment. For `openai` it is the API base (`…/v1`); `/v1` is added when the path is empty. |
| `contextWindow` | Context length in tokens. See below. |
| `maxTokens`, `vision`, `reasoning` | Apply to every model of the server. |
| `enabled` | `false` keeps the entry but stops asking the server. |
| `autoDetect` | `false` stops asking LM Studio and Ollama on this computer. |

Only the global `settings.json` is read, never a project's. An entry that is not valid is left out and `/local-models` says why.

## What YunusPi reads

Each model gets the context the server really allocated, never the model's architecture maximum. A `contextWindow` you set can only lower that number, or fill it in when the server does not report one.

| Kind | Model list | Context |
| --- | --- | --- |
| `lmstudio` | `/api/v1/models` (`/api/v0/models` on older versions), loaded models | the loaded context length |
| `ollama` | `/api/ps` (loaded); with `contextWindow` set, also `/api/tags` (installed) | `/api/ps` for loaded models, otherwise `contextWindow` |
| `llamacpp` | `/v1/models` | `/props` (`n_ctx`), otherwise `contextWindow` |
| `openai` | `/v1/models` | `max_model_len` of the row (what vLLM serves); without it, `contextWindow` |

A model with no known context is left out, and `/local-models` says to set `contextWindow`. Embedding, reranking, speech and similar models are not listed.

### Ollama

Ollama's OpenAI endpoint ignores `num_ctx` and cuts the prompt silently at the server's context length, 4096 by default. YunusPi therefore lists an installed model that is not loaded only when you give the server a `contextWindow`, which must match the context length Ollama runs with (for example the `OLLAMA_CONTEXT_LENGTH` environment variable of the server).

### Context too small

A YunusPi request starts with about 12,000 to 16,000 tokens of instructions and tool definitions, and compaction reserves 16,384 tokens for its summary and the reply. A model with less than 32,768 tokens of context stays in the list, with `too small for YunusPi` in its name, because the first turns would not fit. 64,000 tokens or more is comfortable.

## Keys

Keys are never stored in `settings.json`. Use `/login <id>` (for example `/login box-vllm`), which saves the key in `auth.json` under the server's id. A key saved for an id is sent to whichever server currently has that id. A `models.json` provider of the same id may also hold `apiKey`, `headers`, `compat` and `modelOverrides`, as before; `modelOverrides` win over everything else for that model.

The model list is read with the same `headers` the provider sends. A header value may be text, `$NAME` or `${NAME}` (an environment variable) or `$$` for a dollar sign. A value that starts with `!` is a command; it runs for chat requests but not for reading the model list, so use an environment variable for a server that needs such a header. For Ollama, a `modelOverrides` entry with a `contextWindow` lists that installed model even when it is not loaded.

## Network use

A configured server may be on the LAN or on the internet. Prefer `https` for anything beyond your own network, because the key is sent with every request and `http` does not encrypt it. Redirects are refused, so a key is never forwarded to another address. The model list is read with a 5 second timeout (2 seconds for this computer) and at most 2 MB. Addresses in `169.254.0.0/16` are refused.

## Turn it off

`/local-models auto off` stops the two detected servers. `PI_LOCAL_MODELS=off` in the environment turns off every local server, and `PI_OFFLINE=1` stops all model-list requests.
