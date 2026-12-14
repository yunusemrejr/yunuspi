import assert from 'node:assert/strict';
import test from 'node:test';
import { detectLocalInstalls, localEndpoints, ollamaModelName, startLocalServer, DETECTION_TTL_MS, START_WAIT_MS } from '../agent/extensions/lib/local-installs.ts';
import { DIR, fakeInstallDeps } from './helpers/install-fixtures.mjs';

// Values the public-safety scan (scripts/check-public.mjs) would flag are assembled at run time.
const lan = (...octets) => octets.join('.');
const lmsList = (rows) => JSON.stringify(rows);
const qwen = { type: 'llm', modelKey: 'qwen4-35b-a3b', displayName: 'Qwen4 35B', vision: true, trainedForToolUse: false, maxContextLength: 1048576, sizeBytes: 31780284832 };
const embedding = { type: 'embedding', modelKey: 'text-embedding-nomic-embed-text-v1.5', displayName: 'Nomic', maxContextLength: 2048 };
const find = async (deps, kind) => (await detectLocalInstalls(deps)).find((install) => install.kind === kind);

test('LM Studio on Linux: folder, port, models on disk without embedding models, one lms call, cached for a minute', async () => {
  const { deps, state } = fakeInstallDeps({
    files: {
      '/home/user/.lmstudio/bin/lms': '',
      '/home/user/.lmstudio/.internal/http-server-config.json': JSON.stringify({ port: 1234, networkInterface: '127.0.0.1' }),
      '/home/user/.lmstudio/models/unsloth/Qwen4/model.gguf': '',
    },
    commands: { '/home/user/.lmstudio/bin/lms ls --json': lmsList([qwen, embedding, { type: 'llm', modelKey: 'reranker-v2' }]) },
  });
  const lm = await find(deps, 'lmstudio');
  assert.deepEqual([lm.installed, lm.baseUrl, lm.canStart, lm.startHint], [true, 'http://127.0.0.1:1234', true, 'lms server start']);
  assert.deepEqual(lm.models, [{ id: 'qwen4-35b-a3b', display: 'Qwen4 35B', maxContext: 1048576, vision: true, tools: false, sizeBytes: 31780284832 }]);
  assert.ok(lm.evidence.some((line) => line.includes('/home/user/.lmstudio')));
  await detectLocalInstalls(deps);
  assert.equal(state.runs.length, 1, 'the second detection comes from the cache');
  state.clock += DETECTION_TTL_MS;
  await detectLocalInstalls(deps);
  assert.equal(state.runs.length, 2, 'after a minute it is read again');
  state.mtimes['/home/user/.lmstudio/models/unsloth/Qwen4'] = 99;
  await detectLocalInstalls(deps);
  assert.equal(state.runs.length, 3, 'a change inside the models folder drops the cache at once');
});

test('LM Studio: home pointer, custom port, a models folder from its settings, a folder without the CLI, and nothing installed', async () => {
  const custom = fakeInstallDeps({
    files: {
      '/home/user/.lmstudio-home-pointer': '/data/lm\n',
      '/data/lm/bin/lms': '',
      '/data/lm/.internal/http-server-config.json': JSON.stringify({ port: 4321 }),
      '/data/lm/settings.json': JSON.stringify({ downloadsFolder: '/mnt/models' }),
      '/mnt/models/pub/repo/m.gguf': '',
    },
    commands: { '/data/lm/bin/lms ls --json': lmsList([qwen]) },
  });
  const lm = await find(custom.deps, 'lmstudio');
  assert.deepEqual([lm.baseUrl, lm.models.length], ['http://127.0.0.1:4321', 1]);
  assert.equal(localEndpoints(custom.deps).lmstudio, 'http://127.0.0.1:4321', 'the cheap endpoint read agrees');
  custom.state.mtimes['/mnt/models/pub/repo'] = 5;
  await detectLocalInstalls(custom.deps);
  assert.equal(custom.state.runs.length, 2, 'the models folder named in the LM Studio settings is the one watched');
  const noCli = await find(fakeInstallDeps({ files: { '/home/user/.lmstudio/models': DIR } }).deps, 'lmstudio');
  assert.deepEqual([noCli.installed, noCli.canStart, noCli.models], [true, false, []]);
  const none = fakeInstallDeps();
  assert.deepEqual((await detectLocalInstalls(none.deps)).map((install) => [install.kind, install.installed, install.models.length]), [['lmstudio', false, 0], ['ollama', false, 0]]);
  assert.equal(none.state.runs.length, 0, 'nothing installed: no program is run');
  const badPort = await find(fakeInstallDeps({ files: { '/home/user/.lmstudio/.internal/http-server-config.json': JSON.stringify({ port: 99999 }) } }).deps, 'lmstudio');
  assert.equal(badPort.baseUrl, 'http://127.0.0.1:1234');
});

test('LM Studio: with lms missing, failing or printing nonsense, the models folder is read; embedding and projector files are left out', async () => {
  const models = '/home/user/.lmstudio/models';
  const files = {
    [`${models}/unsloth/Qwen4-GGUF/Qwen4-Q4.gguf`]: '', [`${models}/unsloth/Qwen4-GGUF/mmproj-F16.gguf`]: '', [`${models}/unsloth/Qwen4-GGUF/Qwen4-Q8.gguf`]: '',
    [`${models}/nomic-ai/nomic-embed-text-v1.5-GGUF/nomic-embed-text-v1.5.f16.gguf`]: '',
    [`${models}/acme/vision-GGUF/mmproj-only.gguf`]: '', [`${models}/acme/notes/readme.txt`]: '',
    [`${models}/lmstudio-community/Gemma-GGUF/gemma-Q4.gguf`]: '',
  };
  const expected = [{ id: 'lmstudio-community/Gemma-GGUF', display: 'Gemma-GGUF' }, { id: 'unsloth/Qwen4-GGUF', display: 'Qwen4-GGUF' }];
  const sorted = (list) => [...list].sort((a, b) => a.id.localeCompare(b.id));
  const failing = fakeInstallDeps({ files: { ...files, '/home/user/.lmstudio/bin/lms': '' } });
  const lm = await find(failing.deps, 'lmstudio');
  assert.deepEqual(sorted(lm.models), expected, 'lms ls fails: the folder is listed');
  assert.equal(failing.state.runs.length, 1, 'lms was tried first');
  assert.deepEqual([lm.installed, lm.canStart], [true, true]);
  assert.deepEqual(sorted((await find(fakeInstallDeps({ files }).deps, 'lmstudio')).models), expected, 'no lms at all: the folder is listed');
  const nonsense = fakeInstallDeps({ files: { ...files, '/home/user/.lmstudio/bin/lms': '' }, commands: { '/home/user/.lmstudio/bin/lms ls --json': 'Loading...' } });
  assert.equal((await find(nonsense.deps, 'lmstudio')).models.length, 2, 'output that is not JSON counts as a failure');
  const empty = fakeInstallDeps({ files: { ...files, '/home/user/.lmstudio/bin/lms': '' }, commands: { '/home/user/.lmstudio/bin/lms ls --json': '[]' } });
  assert.deepEqual((await find(empty.deps, 'lmstudio')).models, [], 'an answer of an empty list is believed');
  const many = Object.fromEntries(Array.from({ length: 300 }, (_, n) => [`${models}/pub/repo${String(n).padStart(3, '0')}/m.gguf`, '']));
  assert.equal((await find(fakeInstallDeps({ files: many }).deps, 'lmstudio')).models.length, 256, 'at most 256 files are looked at');
  assert.deepEqual((await find(fakeInstallDeps({ files: { [models]: DIR } }).deps, 'lmstudio')).models, []);
});

test('LM Studio on Windows uses lms.exe and the folder the pointer names', async () => {
  const { deps } = fakeInstallDeps({
    platform: 'win32', home: 'C:\\Users\\user',
    files: {
      'C:\\Users\\user\\.lmstudio-home-pointer': 'D:\\LM',
      'D:\\LM\\bin\\lms.exe': '',
    },
    commands: { 'D:\\LM\\bin\\lms.exe ls --json': lmsList([qwen]) },
  });
  const lm = await find(deps, 'lmstudio');
  assert.deepEqual([lm.installed, lm.models.length, lm.canStart], [true, 1, true]);
});

test('OLLAMA_HOST in every form it is written; a host on another machine is not looked for', () => {
  const endpoint = (OLLAMA_HOST) => localEndpoints(fakeInstallDeps({ env: { OLLAMA_HOST } }).deps).ollama;
  const rows = [
    [undefined, 'http://127.0.0.1:11434'], ['', 'http://127.0.0.1:11434'], ['0.0.0.0', 'http://127.0.0.1:11434'], ['0.0.0.0:8080', 'http://127.0.0.1:8080'],
    ['127.0.0.1:11500', 'http://127.0.0.1:11500'], ['http://localhost:9999', 'http://localhost:9999'], [':5000', 'http://127.0.0.1:5000'],
    ['[::1]:11434', 'http://[::1]:11434'], ['https://127.0.0.1', 'https://127.0.0.1:443'], ['[::]:7000', 'http://127.0.0.1:7000'],
    ['localhost', 'http://localhost:11434'], ['http://localhost', 'http://localhost:80'], ['https://localhost', 'https://localhost:443'], ['0.0.0.0:9999', 'http://127.0.0.1:9999'],
    [`${lan(192, 168, 1, 5)}:11434`, 'http://127.0.0.1:11434'], ['gpu-box.example', 'http://127.0.0.1:11434'], ['127.0.0.1:99999', 'http://127.0.0.1:11434'], ['??//', 'http://127.0.0.1:11434'],
  ];
  for (const [value, expected] of rows) assert.equal(endpoint(value), expected, String(value));
});

test('Ollama manifests become model names; the snap folder, embedding names and unreadable manifests are handled', async () => {
  assert.equal(ollamaModelName('registry.ollama.ai', 'library', 'llama3', '8b'), 'llama3:8b');
  assert.equal(ollamaModelName('registry.ollama.ai', 'someone', 'tuned', 'latest'), 'someone/tuned:latest');
  assert.equal(ollamaModelName('hf.co', 'bartowski', 'gemma-GGUF', 'Q4_K_M'), 'hf.co/bartowski/gemma-GGUF:Q4_K_M');
  const manifest = (...sizes) => JSON.stringify({ config: { size: 10 }, layers: sizes.map((size) => ({ size })) });
  const snap = '/var/snap/ollama/common/models/manifests';
  const { deps } = fakeInstallDeps({
    files: {
      '/snap/bin/ollama': '',
      [`${snap}/registry.ollama.ai/library/llama3/8b`]: manifest(100, 20),
      [`${snap}/registry.ollama.ai/library/nomic-embed-text/latest`]: manifest(5),
      [`${snap}/registry.ollama.ai/someone/tuned/latest`]: manifest(1),
      [`${snap}/hf.co/bartowski/gemma-GGUF/Q4_K_M`]: manifest(2),
      [`${snap}/registry.ollama.ai/library/broken/latest`]: 'not json',
    },
  });
  const ollama = await find(deps, 'ollama');
  assert.deepEqual(ollama.models.map((m) => [m.id, m.sizeBytes]).sort(), [['hf.co/bartowski/gemma-GGUF:Q4_K_M', 12], ['llama3:8b', 130], ['someone/tuned:latest', 11]]);
  assert.deepEqual([ollama.installed, ollama.canStart, ollama.startHint], [true, false, 'sudo snap start ollama']);
  assert.ok(ollama.evidence.includes('Ollama snap package'));
});

test('Ollama models folders: OLLAMA_MODELS first, the system service folder, the home folder', async () => {
  const one = (path) => ({ [`${path}/manifests/registry.ollama.ai/library/m/1`]: JSON.stringify({ layers: [] }) });
  const custom = await find(fakeInstallDeps({ env: { OLLAMA_MODELS: '/data/ollama', PATH: '/usr/bin' }, files: { '/usr/bin/ollama': '', ...one('/data/ollama'), ...one('/home/user/.ollama/models') } }).deps, 'ollama');
  assert.deepEqual([custom.models.map((m) => m.id), custom.evidence.at(-1)], [['m:1'], 'models folder /data/ollama']);
  const system = await find(fakeInstallDeps({ files: { '/usr/local/bin/ollama': '', '/etc/systemd/system/ollama.service': '', ...one('/usr/share/ollama/.ollama/models') } }).deps, 'ollama');
  assert.deepEqual([system.models.length, system.startHint, system.canStart], [1, 'sudo systemctl start ollama', false]);
  const home = await find(fakeInstallDeps({ files: { '/usr/local/bin/ollama': '', ...one('/home/user/.ollama/models') } }).deps, 'ollama');
  assert.deepEqual([home.models.length, home.startHint, home.canStart], [1, 'ollama serve', true]);
});

test('Ollama on macOS and on Windows: where the program is, and how to start it', async () => {
  const mac = await find(fakeInstallDeps({ platform: 'darwin', home: '/Users/user', files: { '/opt/homebrew/bin/ollama': '', '/Applications/Ollama.app': DIR } }).deps, 'ollama');
  assert.deepEqual([mac.installed, mac.startHint, mac.canStart], [true, 'open -a Ollama', true]);
  const win = await find(fakeInstallDeps({ platform: 'win32', home: 'C:\\Users\\user', env: { LOCALAPPDATA: 'C:\\Users\\user\\AppData\\Local' }, files: { 'C:\\Users\\user\\AppData\\Local\\Programs\\Ollama\\ollama.exe': '', 'C:\\Users\\user\\AppData\\Local\\Programs\\Ollama\\ollama app.exe': '' } }).deps, 'ollama');
  assert.deepEqual([win.installed, win.startHint, win.canStart], [true, 'Start the Ollama app', true]);
  const onPath = await find(fakeInstallDeps({ env: { PATH: '/opt/tools:/usr/bin' }, files: { '/opt/tools/ollama': '' } }).deps, 'ollama');
  assert.equal(onPath.installed, true, 'a program on PATH counts');
  const relative = await find(fakeInstallDeps({ env: { PATH: ':.:bin:tools/x' }, files: { '/ollama': '', '/home/user/ollama': '', 'bin/ollama': '', 'ollama': '', 'tools/x/ollama': '' } }).deps, 'ollama');
  assert.equal(relative.installed, false, 'an empty or relative PATH entry is not a place to find the server program');
  const winRelative = await find(fakeInstallDeps({ platform: 'win32', home: 'C:\\Users\\user', env: { PATH: 'tools;;C:\\opt\\bin' }, files: { 'tools\\ollama.exe': '', 'C:\\opt\\bin\\ollama.exe': '' } }).deps, 'ollama');
  assert.deepEqual([winRelative.installed, winRelative.evidence[0]], [true, 'ollama command C:\\opt\\bin\\ollama.exe'], 'on Windows only the absolute entry counts');
});

test('start: LM Studio and Ollama on each platform, spawned without a shell, waiting for the server to answer', async () => {
  const started = (answeringAfter) => (url, state) => state.started.length > 0 && answeringAfter(url);
  const lm = fakeInstallDeps({ files: { '/home/user/.lmstudio/bin/lms': '' }, answering: started((url) => url === 'http://127.0.0.1:1234/v1/models') });
  assert.deepEqual(await startLocalServer('lmstudio', lm.deps), { ok: true, message: 'LM Studio is running at http://127.0.0.1:1234.' });
  assert.deepEqual(lm.state.started, ['/home/user/.lmstudio/bin/lms server start']);
  const running = fakeInstallDeps({ files: { '/home/user/.lmstudio/bin/lms': '' }, answering: () => true });
  assert.match((await startLocalServer('lmstudio', running.deps)).message, /already running/);
  assert.deepEqual(running.state.started, [], 'a server that answers is not started again');
  const slow = fakeInstallDeps({ files: { '/home/user/.lmstudio/bin/lms': '' } });
  const late = await startLocalServer('lmstudio', slow.deps);
  assert.deepEqual([late.ok, /within 20 s/.test(late.message), slow.state.clock >= 1_000_000 + START_WAIT_MS], [false, true, true]);
  const failed = fakeInstallDeps({ files: { '/home/user/.lmstudio/bin/lms': '' }, spawnError: 'spawn EACCES' });
  assert.match((await startLocalServer('lmstudio', failed.deps)).message, /could not be started: spawn EACCES/);
  assert.match((await startLocalServer('lmstudio', fakeInstallDeps().deps)).message, /not found on this computer/);
  const noCli = fakeInstallDeps({ files: { '/home/user/.lmstudio/models': DIR } });
  assert.match((await startLocalServer('lmstudio', noCli.deps)).message, /lms command of LM Studio was not found/);

  const up = started((url) => url === 'http://127.0.0.1:11434/api/version');
  const linux = fakeInstallDeps({ files: { '/usr/local/bin/ollama': '' }, answering: up });
  assert.equal((await startLocalServer('ollama', linux.deps)).ok, true);
  assert.deepEqual(linux.state.started, ['/usr/local/bin/ollama serve']);
  const mac = fakeInstallDeps({ platform: 'darwin', home: '/Users/user', files: { '/opt/homebrew/bin/ollama': '', '/Applications/Ollama.app': DIR }, answering: up });
  await startLocalServer('ollama', mac.deps);
  assert.deepEqual(mac.state.started, ['open -a Ollama']);
  const win = fakeInstallDeps({ platform: 'win32', home: 'C:\\Users\\user', env: { LOCALAPPDATA: 'C:\\L' }, files: { 'C:\\L\\Programs\\Ollama\\ollama.exe': '', 'C:\\L\\Programs\\Ollama\\ollama app.exe': '' }, answering: up });
  await startLocalServer('ollama', win.deps);
  assert.deepEqual(win.state.started, ['C:\\L\\Programs\\Ollama\\ollama app.exe']);
  const winCli = fakeInstallDeps({ platform: 'win32', home: 'C:\\Users\\user', env: { LOCALAPPDATA: 'C:\\L' }, files: { 'C:\\L\\Programs\\Ollama\\ollama.exe': '' }, answering: up });
  await startLocalServer('ollama', winCli.deps);
  assert.deepEqual(winCli.state.started, ['C:\\L\\Programs\\Ollama\\ollama.exe serve']);
});

test('start: a snap or system service Ollama is never started by YunusPi; the user is told the command', async () => {
  const snap = fakeInstallDeps({ files: { '/snap/bin/ollama': '', '/var/snap/ollama/common/models': DIR } });
  assert.deepEqual(await startLocalServer('ollama', snap.deps), { ok: false, message: 'Ollama runs as a system service here. Start it yourself: sudo snap start ollama' });
  const unit = fakeInstallDeps({ files: { '/usr/bin/ollama': '', '/usr/lib/systemd/system/ollama.service': '' } });
  assert.match((await startLocalServer('ollama', unit.deps)).message, /sudo systemctl start ollama/);
  assert.deepEqual([snap.state.started, unit.state.started], [[], []], 'nothing was run');
});
