// Wayland input through the RemoteDesktop portal. The Python helper is mocked at the executor,
// so no portal session starts and no consent dialog appears; the helper's own checks run for real
// only where they need no desktop (event validation, token file, stream placement).
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createComputerUseSession,
  captureGeometry,
  keysymFor,
  textKeysyms,
  portalInputBatches,
  portalTokenFile,
  selectComputerUseBackend,
  validateComputerUse,
} from '../agent/extensions/lib/computer-use.ts';

const helper = fileURLToPath(new URL('../agent/scripts/computer-use-input.py', import.meta.url));

function png(width, height) {
  const data = Buffer.alloc(33);
  Buffer.from('89504e470d0a1a0a', 'hex').copy(data, 0);
  data.writeUInt32BE(13, 8);
  data.write('IHDR', 12, 'ascii');
  data.writeUInt32BE(width, 16);
  data.writeUInt32BE(height, 20);
  return data;
}

const waylandEnv = dir => ({ WAYLAND_DISPLAY: 'wayland-0', PATH: '/usr/bin', PI_CODING_AGENT_DIR: dir });
const all = name => ({ xdotool: '/usr/bin/xdotool', import: '/usr/bin/import', convert: '/usr/bin/convert', xprop: '/usr/bin/xprop', python3: '/usr/bin/python3' })[name];
const portalFacts = { version: 2, devices: 7, monitor: true };

// A desktop with the portal helper mocked: the probe answers with `facts`, a run is recorded or fails.
function portalHarness({ env, lookup = all, facts = portalFacts, screen = { width: 2560, height: 1440 }, failRun, now = () => 1_000 } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'cu-portal-'));
  const calls = [];
  const executor = async (file, args, _signal, input, timeoutMs) => {
    calls.push({ file, args, input: input?.toString(), timeoutMs });
    if (args[0] === '-I' && args[1] === '-c') return Buffer.alloc(0);
    if (args.includes('--probe')) { if (!facts) throw new Error('python3 failed (1): no RemoteDesktop'); return Buffer.from(JSON.stringify(facts)); }
    if (args.includes('--token-file')) { if (failRun) throw new Error(failRun); return Buffer.alloc(0); }
    if (args.some(a => a.endsWith('computer-use-portal.py'))) return Buffer.from('/tmp/shot.png\n');
    if (args.includes('-resize')) return png(1280, Math.round(1280 * screen.height / screen.width));
    return png(screen.width, screen.height);
  };
  const session = createComputerUseSession({ env: env ?? waylandEnv(dir), lookup, executor, now });
  const helperRuns = () => calls.filter(c => c.args.includes('--token-file'));
  return { session, calls, dir, helperRuns, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test('portal pointer actions reject expired screenshots without invoking the input helper', async () => {
  let clock = 1000;
  const h = portalHarness({ now: () => clock });
  try {
    assert.equal((await h.session.execute({ action: 'screenshot' })).details.ok, true);
    clock += 60_001;
    const result = await h.session.execute({ action: 'click', x: 1, y: 1 });
    assert.match(result.details.error, /take a screenshot.*last 60 seconds/);
    assert.equal(h.helperRuns().length, 0);
    assert.equal((await h.session.execute({ action: 'screenshot' })).details.ok, true);
    assert.equal((await h.session.execute({ action: 'click', x: 1, y: 1 })).details.ok, true);
    assert.equal(h.helperRuns().length, 1);
  } finally { h.done(); }
});

test('keysyms: letters, digits, named keys, function and keypad keys, and the X11 values', () => {
  assert.equal(keysymFor('a'), 0x61);
  assert.equal(keysymFor('A'), 0x41);
  assert.equal(keysymFor('7'), 0x37);
  assert.equal(keysymFor('Return'), 0xff0d);
  assert.equal(keysymFor('Escape'), 0xff1b);
  assert.equal(keysymFor('Page_Down'), 0xff56);
  assert.equal(keysymFor('ISO_Left_Tab'), 0xfe20);
  assert.equal(keysymFor('F1'), 0xffbe);
  assert.equal(keysymFor('F12'), 0xffc9);
  assert.equal(keysymFor('F35'), 0xffe0);
  assert.equal(keysymFor('KP_0'), 0xffb0);
  assert.equal(keysymFor('KP_Add'), 0xffab);
  assert.equal(keysymFor('plus'), 0x2b);
  assert.equal(keysymFor('XF86AudioMute'), 0x1008ff12);
  assert.throws(() => keysymFor('constructor'), /no keysym/);
  assert.throws(() => keysymFor('Nonsense'), /no keysym/);
});

test('every key name the validator accepts has a keysym', () => {
  const names = ['a', 'Z', '0', 'F1', 'F35', 'Return', 'KP_Enter', 'Escape', 'BackSpace', 'Tab', 'ISO_Left_Tab', 'space', 'Delete', 'Insert', 'Home', 'End',
    'Page_Up', 'Page_Down', 'Prior', 'Next', 'Left', 'Right', 'Up', 'Down', 'Print', 'Pause', 'Menu', 'Caps_Lock', 'Num_Lock', 'Scroll_Lock',
    ...[...'0123456789'].map(n => `KP_${n}`), 'KP_Add', 'KP_Subtract', 'KP_Multiply', 'KP_Divide', 'KP_Decimal',
    'apostrophe', 'comma', 'period', 'slash', 'backslash', 'semicolon', 'equal', 'minus', 'bracketleft', 'bracketright', 'grave', 'plus',
    'XF86AudioRaiseVolume', 'XF86AudioLowerVolume', 'XF86AudioMute', 'XF86AudioPlay', 'XF86AudioPause', 'XF86AudioNext', 'XF86AudioPrev'];
  for (const key of names) {
    assert.doesNotThrow(() => validateComputerUse({ action: 'key', key }), key);
    assert.equal(Number.isInteger(keysymFor(key)), true, key);
  }
});

test('text keysyms: Latin-1 as is, other characters as Unicode keysyms, newline and tab as keys', () => {
  assert.deepEqual(textKeysyms('Hi'), [0x48, 0x69]);
  assert.deepEqual(textKeysyms('é'), [0xe9]);
  assert.deepEqual(textKeysyms('ş'), [0x01000000 + 0x15f]);
  assert.deepEqual(textKeysyms('€'), [0x01000000 + 0x20ac]);
  assert.deepEqual(textKeysyms('😀'), [0x01000000 + 0x1f600]);
  assert.deepEqual(textKeysyms('a\r\nb\tc'), [0x61, 0xff0d, 0x62, 0xff09, 0x63]);
  assert.throws(() => textKeysyms('a\u0007'), /control characters/);
  assert.throws(() => textKeysyms('\ud800'), /control characters/);
});

test('portal events map coordinates through the latest screenshot', () => {
  const scaled = captureGeometry({ x: 0, y: 0, width: 2560, height: 1440 }, 1280, 720);
  assert.deepEqual(portalInputBatches({ action: 'move', x: 100, y: 50 }, scaled)[0][0], { op: 'motion', x: 200, y: 100, after: 40 });
  const region = captureGeometry({ x: 1000, y: 500, width: 400, height: 200 }, 400, 200, 'region');
  assert.deepEqual(portalInputBatches({ action: 'move', x: 10, y: 20 }, region)[0][0], { op: 'motion', x: 1010, y: 520, after: 40 });
  assert.throws(() => portalInputBatches({ action: 'move', x: 1, y: 1 }), /take a screenshot first/);
  assert.throws(() => portalInputBatches({ action: 'move', x: 1280, y: 0 }, scaled), /x: expected 0\.\.1279/);
  assert.throws(() => portalInputBatches({ action: 'drag', x: 0, y: 0, toX: 0, toY: 720 }, scaled), /toY: expected/);
});

test('portal events per action: click with modifiers, drag path, scroll axes, key chords, typing chunks', () => {
  const capture = captureGeometry({ x: 0, y: 0, width: 1280, height: 720 }, 1280, 720);
  const [click] = portalInputBatches({ action: 'click', x: 5, y: 6, button: 'right', count: 2, modifiers: ['ctrl', 'shift'] }, capture);
  assert.deepEqual(click.map(e => [e.op, e.keysym ?? e.button ?? e.x, e.state]), [
    ['motion', 5, undefined], ['key', 0xffe3, 1], ['key', 0xffe1, 1],
    ['button', 0x111, 1], ['button', 0x111, 0], ['button', 0x111, 1], ['button', 0x111, 0],
    ['key', 0xffe1, 0], ['key', 0xffe3, 0],
  ]);

  const [drag] = portalInputBatches({ action: 'drag', x: 0, y: 0, toX: 80, toY: 40 }, capture);
  assert.equal(drag[1].op, 'button');
  assert.equal(drag[1].state, 1);
  const motions = drag.filter(e => e.op === 'motion');
  assert.equal(motions.length, 9, 'start, seven intermediate steps and the end');
  assert.deepEqual(motions.at(-1), { op: 'motion', x: 80, y: 40, after: 60 });
  assert.deepEqual(motions[4], { op: 'motion', x: 40, y: 20, after: 12 });
  assert.deepEqual(drag.at(-1), { op: 'button', button: 0x110, state: 0, after: undefined });

  const [scroll] = portalInputBatches({ action: 'scroll', x: 1, y: 1, dx: -3, dy: 99 }, capture);
  assert.deepEqual(scroll.filter(e => e.op === 'axis').map(({ axis, steps }) => ({ axis, steps })), [{ axis: 1, steps: -3 }, { axis: 0, steps: 20 }]);

  const [chord] = portalInputBatches({ action: 'key', key: 'ctrl+alt+Delete' }, capture);
  assert.deepEqual(chord.map(e => [e.keysym, e.state]), [[0xffe3, 1], [0xffe9, 1], [0xffff, 1], [0xffff, 0], [0xffe9, 0], [0xffe3, 0]]);

  const typed = portalInputBatches({ action: 'type', text: 'é'.repeat(2000) }, capture);
  assert.deepEqual(typed.map(batch => batch.length), [1600, 1600, 800]);
  assert.deepEqual(typed[0].slice(0, 2), [{ op: 'key', keysym: 0xe9, state: 1, after: undefined }, { op: 'key', keysym: 0xe9, state: 0, after: 10 }]);
  assert.deepEqual(portalInputBatches({ action: 'wait', ms: 100 }, capture), []);
});

test('backend selection: X11, portal with input, screenshot-only portal, nothing', () => {
  const wayland = { WAYLAND_DISPLAY: 'wayland-0', PATH: '/usr/bin' };
  // Wayland with the RemoteDesktop portal: native windows win over XWayland, even when xdotool works.
  const withInput = selectComputerUseBackend({ ...wayland, DISPLAY: ':0' }, all, true, true);
  assert.equal(withInput.backend, 'portal');
  assert.equal(withInput.input, 'portal');
  assert.equal(selectComputerUseBackend(wayland, all, true, true).input, 'portal');
  // Without portal input the earlier order holds.
  const xwayland = selectComputerUseBackend({ ...wayland, DISPLAY: ':0' }, all, true, false);
  assert.deepEqual([xwayland.backend, xwayland.input], ['x11', 'x11']);
  const screenshotOnly = selectComputerUseBackend(wayland, all, true, false);
  assert.deepEqual([screenshotOnly.backend, screenshotOnly.input], ['portal', 'none']);
  // A plain X11 session never reads the portal flag; no python means no portal at all.
  const x11 = selectComputerUseBackend({ DISPLAY: ':0', PATH: '/usr/bin' }, all, false, true);
  assert.deepEqual([x11.backend, x11.input], ['x11', 'x11']);
  assert.deepEqual([selectComputerUseBackend(wayland, all, false, false).backend, selectComputerUseBackend({}, () => undefined, false).input], ['none', 'none']);
  assert.equal(selectComputerUseBackend({ DISPLAY: ':0', PATH: '/usr/bin' }, () => undefined, false, true).input, 'none');
});

test('the token file sits in the YunusPi agent directory', () => {
  assert.equal(portalTokenFile({ PI_CODING_AGENT_DIR: '/data/agent' }), '/data/agent/computer-use-portal.json');
  assert.match(portalTokenFile({}), /\/\.pi\/agent\/computer-use-portal\.json$/);
});

test('status names the portal input path and says the first input asks once', async () => {
  const h = portalHarness();
  try {
    const status = await h.session.execute({ action: 'status' });
    assert.equal(status.details.ok, true);
    assert.equal(status.details.backend, 'portal');
    assert.equal(status.details.input.path, 'portal');
    assert.match(status.details.input.note, /first input asks the person at the machine once/);
    assert.equal(status.details.portal.input, true);
    assert.equal(status.details.portal.consentSaved, false);
    assert.deepEqual(status.details.portal.remoteDesktop, { version: 2, keyboard: true, pointer: true, monitor: true });
    assert.equal(h.helperRuns().length, 0, 'status never starts a portal session');
    writeFileSync(path.join(h.dir, 'computer-use-portal.json'), '{"restoreToken":"t"}', { mode: 0o600 });
    const again = await h.session.execute({ action: 'status' });
    assert.equal(again.details.portal.consentSaved, true);
    assert.match(again.details.input.note, /consent was saved/);
  } finally { h.done(); }
});

test('status keeps screenshots only when the RemoteDesktop portal is missing or incomplete', async () => {
  for (const facts of [null, { version: 2, devices: 1, monitor: true }, { version: 2, devices: 7, monitor: false }]) {
    const h = portalHarness({ facts });
    try {
      const status = await h.session.execute({ action: 'status' });
      assert.equal(status.details.backend, 'portal');
      assert.equal(status.details.input.path, 'none');
      assert.equal(status.details.portal.screenshot, true);
      assert.equal(status.details.portal.input, false);
      assert.match(status.details.portal.inputReason, /use X11 for input/);
      await h.session.execute({ action: 'screenshot' });
      const click = await h.session.execute({ action: 'click', x: 1, y: 1 });
      assert.equal(click.details.ok, false);
      assert.match(click.details.error, /requires X11 with xdotool\. The Wayland portal supports screenshots only/);
    } finally { h.done(); }
  }
});

test('a click goes to the helper in desktop pixels with the desktop size, and asks for consent while no token exists', async () => {
  const h = portalHarness();
  try {
    await h.session.execute({ action: 'screenshot' });
    const click = await h.session.execute({ action: 'click', x: 640, y: 360, button: 'left' });
    assert.equal(click.details.ok, true);
    assert.equal(click.details.backend, 'portal');
    assert.equal(click.details.inputActions, 1);
    const [run] = h.helperRuns();
    assert.equal(run.file, '/usr/bin/python3');
    assert.deepEqual(run.args.slice(0, 5), ['-I', helper, '--token-file', path.join(h.dir, 'computer-use-portal.json'), '--consent-seconds']);
    assert.equal(run.args[5], '80');
    assert.equal(run.timeoutMs, 80_000 + 15_000, 'the first run waits for the person to answer');
    const sent = JSON.parse(run.input);
    assert.deepEqual(sent.desktop, { width: 2560, height: 1440 });
    assert.deepEqual(sent.events[0], { op: 'motion', x: 1280, y: 720, after: 40 });
    assert.deepEqual(sent.events.slice(1).map(e => [e.op, e.button, e.state]), [['button', 0x110, 1], ['button', 0x110, 0]]);
  } finally { h.done(); }
});

test('once the token exists the helper is given a short wait', async () => {
  const h = portalHarness();
  try {
    writeFileSync(path.join(h.dir, 'computer-use-portal.json'), '{"restoreToken":"t"}', { mode: 0o600 });
    await h.session.execute({ action: 'screenshot' });
    await h.session.execute({ action: 'key', key: 'Return' });
    const [run] = h.helperRuns();
    assert.equal(run.args[5], '10');
    assert.equal(run.timeoutMs, 25_000);
  } finally { h.done(); }
});

test('type and key keep the screenshot rule, and typing in chunks makes one helper run per chunk', async () => {
  const h = portalHarness();
  try {
    const early = await h.session.execute({ action: 'type', text: 'x' });
    assert.equal(early.details.ok, false);
    assert.match(early.details.error, /take a screenshot or list windows/);
    await h.session.execute({ action: 'screenshot' });
    const typed = await h.session.execute({ action: 'type', text: 'ş'.repeat(1700) });
    assert.equal(typed.details.ok, true);
    assert.equal(h.helperRuns().length, 3);
    assert.equal(JSON.parse(h.helperRuns()[0].input).events[0].keysym, 0x01000000 + 0x15f);
  } finally { h.done(); }
});

test('a batch of portal steps ends with one screenshot, and windows and focus say the portal cannot do them', async () => {
  const h = portalHarness();
  try {
    await h.session.execute({ action: 'screenshot' });
    const batch = await h.session.execute({ action: 'batch', steps: [{ action: 'move', x: 1, y: 1 }, { action: 'click', x: 2, y: 2 }, { action: 'key', key: 'ctrl+s' }], screenshot: true });
    assert.equal(batch.details.ok, true);
    assert.equal(batch.details.completed, 3);
    assert.equal(h.helperRuns().length, 3);
    assert.equal(batch.content.at(-1).type, 'image');
    for (const request of [{ action: 'windows' }, { action: 'focus', title: 'Files' }]) {
      const result = await h.session.execute(request);
      assert.equal(result.details.ok, false);
      assert.match(result.details.error, /cannot list or focus windows/);
    }
  } finally { h.done(); }
});

test('a declined or failed helper run is an error that names the portal, with no typed text', async () => {
  const h = portalHarness({ failRun: 'python3 failed (1): The person at the machine declined desktop input, or the portal refused it.' });
  try {
    await h.session.execute({ action: 'screenshot' });
    const result = await h.session.execute({ action: 'type', text: 'secret-looking text' });
    assert.equal(result.details.ok, false);
    assert.match(result.details.error, /declined desktop input/);
    assert.doesNotMatch(JSON.stringify(result), /secret-looking/);
  } finally { h.done(); }
});

test('the helper rejects bad events before it touches the desktop', { skip: spawnSync('python3', ['-I', '-c', 'import gi']).status !== 0 && 'python3 gi is not installed' }, () => {
  const run = input => spawnSync('python3', ['-I', helper, '--token-file', '/tmp/cu-portal-unused.json', '--consent-seconds', '1'], { input, encoding: 'utf8' });
  for (const bad of ['not json', '[]', '{"events":[]}', '{"events":[{"op":"rm"}]}', '{"events":[{"op":"key","keysym":"a","state":1}]}',
    '{"events":[{"op":"motion","x":1,"y":1}]}', `{"events":[{"op":"key","keysym":65,"state":1,"after":5000}]}`]) {
    const result = run(bad);
    assert.equal(result.status, 1, bad);
    assert.match(result.stderr, /Expected|not JSON|not an object|Unsupported/, bad);
  }
  assert.equal(spawnSync('python3', ['-I', helper, '--token-file', 'relative.json', '--consent-seconds', '1'], { input: '{}', encoding: 'utf8' }).status, 1);
});

test('the helper keeps the restore token at mode 0600 and ignores a loose, foreign or linked file', { skip: spawnSync('python3', ['-I', '-c', 'import gi']).status !== 0 && 'python3 gi is not installed' }, () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cu-token-'));
  const script = `
import importlib.util, json, os, sys
spec = importlib.util.spec_from_file_location('helper', ${JSON.stringify(helper)})
module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module)
file = os.path.join(${JSON.stringify(dir)}, 'agent', 'computer-use-portal.json')
module.save_token(file, 'token-1')
saved = [oct(os.stat(file).st_mode & 0o777), module.load_token(file)]
module.save_token(file, 'token-2')
replaced = module.load_token(file)
os.chmod(file, 0o644)
loose = module.load_token(file)
os.chmod(file, 0o600)
os.symlink(file, file + '.link')
linked = module.load_token(file + '.link')
print(json.dumps([saved, replaced, loose, linked, sorted(os.listdir(os.path.dirname(file)))]))
`;
  try {
    const result = spawnSync('python3', ['-I', '-c', script], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), [['0o600', 'token-1'], 'token-2', null, null, ['computer-use-portal.json', 'computer-use-portal.json.link']]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the helper places a pixel of the screenshot on the right screen stream', { skip: spawnSync('python3', ['-I', '-c', 'import gi']).status !== 0 && 'python3 gi is not installed' }, () => {
  const script = `
import importlib.util, json
spec = importlib.util.spec_from_file_location('helper', ${JSON.stringify(helper)})
module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module)
one = [(7, {'size': (1920, 1080), 'position': (0, 0)})]
two = [(1, {'size': (1920, 1080), 'position': (0, 0)}), (2, {'size': (1280, 1024), 'position': (1920, 0)})]
out = [module.place(one, {'width': 1920, 'height': 1080}, 100, 50),
       module.place(one, {'width': 3840, 'height': 2160}, 3839, 2159),
       module.place(two, {'width': 3200, 'height': 1080}, 2000, 10)]
try:
    module.place(two, {'width': 3200, 'height': 1080}, 2000, 1070)
    out.append('placed')
except RuntimeError as error:
    out.append(str(error))
print(json.dumps(out))
`;
  const result = spawnSync('python3', ['-I', '-c', script], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), [[7, 100, 50], [7, 1919.5, 1079.5], [2, 80, 10], 'That point is not on a screen the person shared with the portal.']);
});
