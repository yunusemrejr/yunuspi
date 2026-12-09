// The words and facts of Settings > Local models. The harness decides what a server's models are;
// this only says them: what a server's state reads as, and how a context length is written.

/** The kinds the harness speaks to, with the address each usually listens on. */
export const LOCAL_KIND_CHOICES = [
  { kind: 'lmstudio', label: 'LM Studio', placeholder: 'http://127.0.0.1:1234' },
  { kind: 'ollama', label: 'Ollama', placeholder: 'http://127.0.0.1:11434' },
  { kind: 'llamacpp', label: 'llama.cpp server', placeholder: 'http://127.0.0.1:8080' },
  { kind: 'openai', label: 'OpenAI-compatible', placeholder: 'http://127.0.0.1:8000/v1' },
];

export const kindLabel = kind => LOCAL_KIND_CHOICES.find(choice => choice.kind === kind)?.label ?? kind;

/** A context length the way model cards write it: 32768 is 32K, 131072 is 128K; anything else in full. */
export function contextLabel(tokens) {
  if (typeof tokens !== 'number' || !Number.isFinite(tokens) || tokens <= 0) return '';
  return tokens >= 1024 && tokens % 1024 === 0 ? `${tokens / 1024}K` : tokens.toLocaleString('en');
}

const plural = (count, one, many) => `${count} ${count === 1 ? one : many}`;

/**
 * What a server's last answer reads as. `probe` is undefined while it is being asked.
 * `tone` is 'idle' for a state that is not a fault, 'ok' for models found and 'warn' for anything to act on.
 */
export function serverState(server, probe) {
  if (!probe) return { text: 'Checking…', tone: 'idle', notes: [], refused: false };
  if (probe.ok) {
    const count = probe.models.length;
    if (count) return { text: plural(count, 'model', 'models'), tone: 'ok', notes: probe.notes, refused: false };
    const loadedOnly = server.kind === 'lmstudio' || server.kind === 'ollama';
    if (probe.notes.length) return { text: 'No usable models', tone: 'warn', notes: probe.notes, refused: false };
    return { text: loadedOnly ? 'Running, no model loaded' : 'Running, no models listed', tone: 'idle', notes: [], refused: false };
  }
  if (probe.refused) return { text: 'The server wants an API key.', tone: 'warn', notes: [], refused: true };
  if (probe.absent && server.implicit) return { text: 'Not running', tone: 'idle', notes: [], refused: false };
  return { text: probe.error || 'The server could not be read.', tone: 'warn', notes: [], refused: false };
}

/** One line for a server whose kind lists only what is loaded and needs a context length for the rest. */
export function serverHint(server) {
  if (server.kind === 'ollama' && !server.contextWindow) return 'Lists loaded models only. Add the server with a context length to list installed ones.';
  return '';
}

/** Where a row says the server is. */
export const whereOf = server => (server.implicit ? 'Looked for on this computer' : server.baseUrl);
