// The words and facts of Settings > Local models. The harness decides what a server's models are;
// this only says them: what a server's state reads as, and how a context length is written.

/** The kinds the harness speaks to, with the address each usually listens on. */
export const LOCAL_KIND_CHOICES = [
  { kind: 'lmstudio', label: 'LM Studio', placeholder: 'http://127.0.0.1:1234' },
  { kind: 'ollama', label: 'Ollama', placeholder: 'http://127.0.0.1:11434' },
  { kind: 'llamacpp', label: 'llama.cpp server', placeholder: 'http://127.0.0.1:8080' },
  { kind: 'openai', label: 'OpenAI-compatible', placeholder: 'http://127.0.0.1:8000/v1' },
  { kind: 'anthropic', label: 'Anthropic-compatible', placeholder: 'https://api.example.com/anthropic' },
];

/** Only the two compatible-endpoint kinds are given their model ids by hand: their servers need not list them. */
export const takesModelIds = kind => kind === 'openai' || kind === 'anthropic';

export const kindLabel = kind => LOCAL_KIND_CHOICES.find(choice => choice.kind === kind)?.label ?? kind;

/** A context length the way model cards write it: 32768 is 32K, 131072 is 128K; anything else in full. */
export function contextLabel(tokens) {
  if (typeof tokens !== 'number' || !Number.isFinite(tokens) || tokens <= 0) return '';
  return tokens >= 1024 && tokens % 1024 === 0 ? `${tokens / 1024}K` : tokens.toLocaleString('en');
}

const plural = (count, one, many) => `${count} ${count === 1 ? one : many}`;

/** An install of LM Studio or Ollama that is on this computer with its server down: the one state Start can change. */
export const installedButStopped = install => Boolean(install?.installed && !install.running);

/** What a detected install reads as when its server is not answering. */
export function installState(install) {
  if (!install?.installed) return { text: 'Not installed', tone: 'idle' };
  const onDisk = install.modelCount > 0 ? ` · ${plural(install.modelCount, 'model', 'models')} on disk` : '';
  return { text: `Installed, not running${onDisk}`, tone: 'idle' };
}

/**
 * What a server's last answer reads as. `probe` is undefined while it is being asked; `install` is what the
 * harness found of a detected server's program (see the installs request), when it is known.
 * `tone` is 'idle' for a state that is not a fault, 'ok' for models found and 'warn' for anything to act on.
 */
export function serverState(server, probe, install) {
  if (!probe) return { text: 'Checking…', tone: 'idle', notes: [], refused: false };
  if (probe.ok) {
    const count = probe.models.length;
    if (count) return { text: plural(count, 'model', 'models'), tone: 'ok', notes: probe.notes, refused: false };
    const downloaded = server.kind === 'lmstudio' || server.kind === 'ollama';
    if (probe.notes.length) return { text: 'No usable models', tone: 'warn', notes: probe.notes, refused: false };
    return { text: downloaded ? 'Running, no models downloaded' : 'Running, no models listed', tone: 'idle', notes: [], refused: false };
  }
  if (probe.refused) return { text: 'The server wants an API key.', tone: 'warn', notes: [], refused: true };
  if (probe.absent && server.implicit) return { ...(install ? installState(install) : { text: 'Not running', tone: 'idle' }), notes: [], refused: false };
  return { text: probe.error || 'The server could not be read.', tone: 'warn', notes: [], refused: false };
}

/** Where a row says the server is. */
export const whereOf = server => (server.implicit ? 'Looked for on this computer' : server.baseUrl);
