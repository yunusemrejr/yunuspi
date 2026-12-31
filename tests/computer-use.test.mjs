import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  validateComputerUse,
  createComputerUseSession,
  captureGeometry,
  mapCoordinate,
  inputArguments,
  selectComputerUseBackend,
  findExecutable,
} from '../agent/extensions/lib/computer-use.ts';

// Minimal buffer with a real PNG signature and IHDR; the session only reads those.
function png(width, height) {
  const data = Buffer.alloc(33);
  Buffer.from('89504e470d0a1a0a', 'hex').copy(data, 0);
  data.writeUInt32BE(13, 8);
  data.write('IHDR', 12, 'ascii');
  data.writeUInt32BE(width, 16);
  data.writeUInt32BE(height, 20);
  return data;
}

const x11Env = { DISPLAY: ':90', PATH: '/usr/bin:/bin' };
const x11Lookup = name => ({
  xdotool: '/usr/bin/xdotool', import: '/usr/bin/import',
  convert: '/usr/bin/convert', xprop: '/usr/bin/xprop',
})[name];

function harness(overrides = {}) {
  const calls = [];
  let activeWindow = '111';
  const windows = overrides.windows ?? [
    { id: '111', title: 'Terminal', position: { x: 0, y: 0 }, size: { width: 1280, height: 800 } },
    { id: '222', title: 'Editor', position: { x: 100, y: 50 }, size: { width: 640, height: 480 } },
  ];
  const screen = overrides.screen ?? { width: 1280, height: 800 };
  const executor = overrides.executor ?? (async (file, args) => {
    calls.push({ file, args });
    if (args[0] === 'mousemove' && `${args[1]}x${args[2]}` === overrides.failMousemove) throw new Error('boom');
    if (args[0] === 'type') overrides.onType?.();
    switch (args[0]) {
      case 'getdisplaygeometry': return Buffer.from(`${screen.width}x${screen.height}`);
      case 'search': return Buffer.from(windows.map(w => w.id).join('\n'));
      case 'getwindowname': return Buffer.from(windows.find(w => w.id === args[1])?.title ?? '');
      case 'getwindowgeometry': {
        const w = windows.find(w => w.id === args[1]);
        if (!w) throw new Error('no such window');
        return Buffer.from(`Window ${w.id}\n  Position: ${w.position.x},${w.position.y} (screen: 0)\n  Geometry: ${w.size.width}x${w.size.height}\n`);
      }
      case 'getactivewindow': case 'getwindowfocus': return Buffer.from(`${activeWindow}\n`);
      case 'mousemove': return Buffer.alloc(0);
      default: {
        if (args.includes('-window')) return png(screen.width, screen.height);
        const crop = args.indexOf('-crop');
        if (crop >= 0) {
          const [, w, h] = /^(\d+)x(\d+)@?/.exec(args[crop + 1]);
          return png(Number(w), Number(h));
        }
        if (args.includes('-resize')) return png(1280, Math.round(1280 * screen.height / screen.width));
        return Buffer.alloc(0);
      }
    }
  });
  let clock = overrides.now ?? 1_000_000;
  const session = createComputerUseSession({
    env: overrides.env ?? x11Env,
    lookup: overrides.lookup ?? x11Lookup,
    executor,
    now: () => clock,
  });
  return { session, calls, advance: ms => { clock += ms; }, setClock: value => { clock = value; }, setActive: id => { activeWindow = id; } };
}

test('validation accepts common actions and rejects an unknown one by name', () => {
  for (const params of [
    { action: 'status' }, { action: 'windows' },
    { action: 'screenshot', region: { x: 0, y: 0, width: 10, height: 10 } },
    { action: 'focus', title: 'Terminal' }, { action: 'focus', window: '123' },
    { action: 'key', key: 'ctrl+s' }, { action: 'key', key: 'Return' },
    { action: 'type', text: 'hello' }, { action: 'wait', ms: 50 },
    { action: 'batch', steps: [{ action: 'move', x: 1, y: 2 }, { action: 'key', key: 'Return' }] },
  ]) assert.doesNotThrow(() => validateComputerUse(params), JSON.stringify(params));
  assert.throws(() => validateComputerUse({ action: 'explode' }), /^Error: action: choose a supported/);
});

test('validation messages name the failing field', () => {
  assert.throws(() => validateComputerUse({ action: 'click', y: 2 }), /^Error: x: is required/);
  assert.throws(() => validateComputerUse({ action: 'click', x: 1, y: 2, extra: true }), /extra: is not a valid field for click/);
  assert.throws(() => validateComputerUse({ action: 'click', x: 1, y: 2, count: 4 }), /count/);
  assert.throws(() => validateComputerUse({ action: 'click', x: 1, y: 2, button: 'back' }), /button/);
  assert.throws(() => validateComputerUse({ action: 'key', key: 'ctrl + s' }), /^Error: key: must match pattern/);
  assert.throws(() => validateComputerUse({ action: 'key', key: 'ctrl+ctrl+s' }), /do not repeat modifiers/);
  assert.throws(() => validateComputerUse({ action: 'focus', title: '   ' }), /title/);
  assert.throws(() => validateComputerUse({ action: 'focus', title: 'a', window: '1' }), /window\/title: supply exactly one/);
  assert.throws(() => validateComputerUse({ action: 'screenshot', window: '1', region: { x: 0, y: 0, width: 2, height: 2 } }), /region: choose either/);
  assert.throws(() => validateComputerUse({ action: 'type', text: 'x'.repeat(2001) }), /text/);
  assert.throws(() => validateComputerUse({ action: 'wait', ms: 10 }), /ms/);
  assert.throws(() => validateComputerUse({ action: 'batch', steps: [] }), /^Error: steps: supply 1 to 10/);
  assert.throws(() => validateComputerUse({ action: 'batch', steps: [{ action: 'click', x: 1 }] }), /^Error: steps\[0\]\.y:/);
  assert.throws(() => validateComputerUse({ action: 'batch', steps: Array.from({ length: 11 }, () => ({ action: 'wait', ms: 50 })) }), /steps: supply 1 to 10/);
});

test('findExecutable scans absolute PATH entries and skips non-executables', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cu-path-'));
  try {
    writeFileSync(path.join(dir, 'plain'), '');
    writeFileSync(path.join(dir, 'tool'), '#!/bin/sh\n');
    chmodSync(path.join(dir, 'tool'), 0o755);
    assert.equal(findExecutable('tool', { PATH: `relative:${dir}:/usr/bin` }), path.join(dir, 'tool'));
    assert.equal(findExecutable('plain', { PATH: dir }), undefined);
    assert.equal(findExecutable('tool', { PATH: dir }), path.join(dir, 'tool'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('backend selection: X11 present, Wayland only, nothing available', () => {
  const all = name => ({ xdotool: '/usr/bin/xdotool', import: '/usr/bin/import', convert: '/usr/bin/convert', xprop: '/usr/bin/xprop' })[name];
  assert.equal(selectComputerUseBackend({ DISPLAY: ':0', PATH: '/usr/bin' }, all, false).backend, 'x11');
  const wayland = selectComputerUseBackend({ WAYLAND_DISPLAY: 'wayland-0', PATH: '/usr/bin' }, all, true);
  assert.equal(wayland.backend, 'portal');
  assert.equal(wayland.wayland, true);
  assert.equal(selectComputerUseBackend({ WAYLAND_DISPLAY: 'wayland-0', PATH: '/usr/bin' }, all, false).backend, 'none');
  const none = selectComputerUseBackend({}, () => undefined, false);
  assert.equal(none.backend, 'none');
  assert.match(none.x11Reason, /DISPLAY is not set/);
  assert.match(none.portalReason, /No Wayland session/);
  const xwayland = selectComputerUseBackend({ DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0', PATH: '/usr/bin' }, all, true);
  assert.equal(xwayland.backend, 'x11');
});

test('coordinate mapping uses the last screenshot scale and origin', () => {
  const screen = captureGeometry({ x: 0, y: 0, width: 2560, height: 1600 }, 1280, 800);
  assert.deepEqual(mapCoordinate(screen, 0, 0), [0, 0]);
  assert.deepEqual(mapCoordinate(screen, 640, 400), [1280, 800]);
  assert.deepEqual(mapCoordinate(screen, 1279, 799), [2558, 1598]);
  const region = captureGeometry({ x: 300, y: 200, width: 2560, height: 1600 }, 1280, 800, 'region');
  assert.deepEqual(mapCoordinate(region, 100, 50), [500, 300]);
  const small = captureGeometry({ x: 0, y: 0, width: 640, height: 480 }, 640, 480);
  assert.deepEqual(mapCoordinate(small, 639, 479), [639, 479]);
  assert.throws(() => mapCoordinate(undefined, 1, 1), /x\/y: take a screenshot first/);
  assert.throws(() => mapCoordinate(small, 640, 1), /x: expected 0\.\.639/);
  assert.throws(() => mapCoordinate(small, 1, 480), /y: expected 0\.\.479/);
});

test('input arguments per action, with modifiers, clamping and chunking', () => {
  const capture = captureGeometry({ x: 100, y: 50, width: 640, height: 480 }, 640, 480, 'region');
  assert.deepEqual(inputArguments({ action: 'move', x: 10, y: 20 }, capture), [['mousemove', '110', '70']]);
  assert.deepEqual(inputArguments({ action: 'click', x: 1, y: 2, button: 'right', count: 3, modifiers: ['ctrl', 'shift'] }, capture), [[
    'mousemove', '101', '52', 'keydown', 'Control_L', 'keydown', 'Shift_L',
    'click', '--repeat', '3', '3', 'keyup', 'Shift_L', 'keyup', 'Control_L',
  ]]);
  assert.deepEqual(inputArguments({ action: 'drag', x: 0, y: 0, toX: 10, toY: 20 }, capture), [[
    'mousemove', '100', '50', 'mousedown', '1', 'sleep', '0.05',
    'mousemove', '110', '70', 'sleep', '0.05', 'mouseup', '1',
  ]]);
  assert.deepEqual(inputArguments({ action: 'scroll', x: 5, y: 5, dx: 25, dy: -5 }, capture), [[
    'mousemove', '105', '55', 'click', '--repeat', '20', '7', 'click', '--repeat', '5', '4',
  ]]);
  assert.deepEqual(inputArguments({ action: 'scroll', x: 5, y: 5, dx: -30, dy: 0 }, capture), [[
    'mousemove', '105', '55', 'click', '--repeat', '20', '6',
  ]]);
  assert.deepEqual(inputArguments({ action: 'key', key: 'ctrl+shift+t' }), [['key', '--clearmodifiers', 'ctrl+shift+t']]);
  const typed = inputArguments({ action: 'type', text: 'a'.repeat(2000) });
  assert.equal(typed.length, 2000);
  assert.ok(typed.every(args => args.at(-1).length === 1));
  assert.equal(typed.map(args => args.at(-1)).join(''), 'a'.repeat(2000));
  const emoji = inputArguments({ action: 'type', text: '😀'.repeat(1000) });
  assert.equal(emoji.map(args => [...args.at(-1)].join('')).join(''), '😀'.repeat(1000));
  for (const args of emoji) assert.doesNotMatch(args.at(-1), /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
});

test('look before type and key, measured from the injected clock', async () => {
  const fresh = harness();
  let result = await fresh.session.execute({ action: 'type', text: 'hi' });
  assert.equal(result.details.ok, false);
  assert.match(result.details.error, /type: take a screenshot or list windows .* within the last 60 seconds/);
  assert.equal(result.isError, true);

  await fresh.session.execute({ action: 'windows' });
  fresh.advance(60_001);
  result = await fresh.session.execute({ action: 'key', key: 'Return' });
  assert.match(result.details.error, /take a screenshot or list windows/);

  const shot = harness();
  assert.equal((await shot.session.execute({ action: 'screenshot' })).details.ok, true);
  shot.advance(59_000);
  assert.equal((await shot.session.execute({ action: 'type', text: 'still fresh' })).details.ok, true);
});

test('pointer input requires a recent screenshot even after listing windows', async () => {
  const h = harness();
  assert.equal((await h.session.execute({ action: 'screenshot' })).details.ok, true);
  h.advance(60_001);
  assert.equal((await h.session.execute({ action: 'windows' })).details.ok, true);
  const actions = [
    { action: 'move', x: 1, y: 2 }, { action: 'click', x: 1, y: 2 },
    { action: 'drag', x: 1, y: 2, toX: 3, toY: 4 }, { action: 'scroll', x: 1, y: 2, dx: 0, dy: 1 },
  ];
  for (const action of actions) assert.match((await h.session.execute(action)).details.error, /take a screenshot.*last 60 seconds/);
  const batch = await h.session.execute({ action: 'batch', steps: actions.slice(0, 2) });
  assert.equal(batch.details.completed, 0);
  assert.equal(h.calls.some(call => call.args[0] === 'mousemove'), false);
  assert.equal((await h.session.execute({ action: 'screenshot' })).details.ok, true);
  assert.equal((await h.session.execute(actions[1])).details.ok, true);
});

test('focusing a window invalidates the previous screenshot coordinates', async () => {
  const h = harness();
  await h.session.execute({ action: 'screenshot' });
  assert.equal((await h.session.execute({ action: 'focus', window: '222' })).details.ok, true);
  assert.match((await h.session.execute({ action: 'click', x: 1, y: 1 })).details.error, /take a screenshot first/);
  assert.match((await h.session.execute({ action: 'type', text: 'x' })).details.error, /take a screenshot or list windows/);
  assert.equal(h.calls.some(call => call.args[0] === 'mousemove'), false);
  await h.session.execute({ action: 'screenshot' });
  assert.equal((await h.session.execute({ action: 'click', x: 1, y: 1 })).details.ok, true);
});

test('X11 typing and keys stop when the observed active window changes or disappears', async () => {
  const h = harness();
  await h.session.execute({ action: 'screenshot' });
  h.setActive('222');
  assert.match((await h.session.execute({ action: 'type', text: 'private' })).details.error, /active window changed or could not be verified/);
  assert.equal(h.calls.some(call => call.args[0] === 'type'), false);
  h.setActive('111');
  assert.match((await h.session.execute({ action: 'key', key: 'Return' })).details.error, /active window changed or could not be verified/);
  await h.session.execute({ action: 'windows' });
  assert.equal((await h.session.execute({ action: 'key', key: 'Return' })).details.ok, true);
  h.setActive('');
  const batch = await h.session.execute({ action: 'batch', steps: [{ action: 'type', text: 'more' }, { action: 'key', key: 'Return' }] });
  assert.equal(batch.details.ok, false);
  assert.equal(batch.details.completed, 0);
  assert.match(batch.details.error, /active window changed or could not be verified/);
});

test('X11 checks focus again between individual characters', async () => {
  let h;
  h = harness({ onType: () => h.setActive('222') });
  await h.session.execute({ action: 'screenshot' });
  const result = await h.session.execute({ action: 'type', text: 'a'.repeat(1000) });
  assert.match(result.details.error, /active window changed or could not be verified/);
  assert.deepEqual(h.calls.filter(call => call.args[0] === 'type').map(c => c.args), [
    ['type', '--window', '111', '--clearmodifiers', '--delay', '12', '--', 'a'],
  ]);
});

test('a failed screenshot does not leave an earlier coordinate map usable', async () => {
  const h = harness();
  await h.session.execute({ action: 'screenshot' });
  const failed = await h.session.execute({ action: 'screenshot', region: { x: 1000, y: 700, width: 400, height: 200 } });
  assert.equal(failed.details.ok, false);
  assert.match((await h.session.execute({ action: 'click', x: 1, y: 1 })).details.error, /take a screenshot first/);
  assert.equal(h.calls.some(call => call.args[0] === 'mousemove'), false);
});

test('the input cap counts input actions and stops at 300', async () => {
  const { session } = harness();
  assert.equal((await session.execute({ action: 'screenshot' })).details.ok, true);
  for (let i = 0; i < 300; i++) {
    const result = await session.execute({ action: 'move', x: 0, y: 0 });
    assert.equal(result.details.ok, true, `action ${i + 1}`);
  }
  const blocked = await session.execute({ action: 'move', x: 0, y: 0 });
  assert.equal(blocked.details.ok, false);
  assert.match(blocked.details.error, /session limit of 300 reached/);
  assert.equal(blocked.details.inputActions, 300);
});

test('batch stops at the first failure and skips the final screenshot', async () => {
  const h = harness({ failMousemove: '7x7' });
  // A screenshot makes the window space current (and would be captured by the final screenshot).
  assert.equal((await h.session.execute({ action: 'screenshot' })).details.ok, true);
  const result = await h.session.execute({ action: 'batch', screenshot: true, steps: [
    { action: 'move', x: 1, y: 1 },
    { action: 'move', x: 7, y: 7 },
    { action: 'move', x: 2, y: 2 },
  ] });
  assert.equal(result.details.ok, false);
  assert.equal(result.details.completed, 1);
  assert.match(result.details.error, /boom/);
  assert.equal(result.content.length, 1, 'no image when the batch failed');
  assert.equal(h.calls.some(call => call.args[0] === 'mousemove' && call.args[1] === '102' && call.args[2] === '52'), false);
});

test('batch returns one final screenshot after all steps', async () => {
  const h = harness();
  assert.equal((await h.session.execute({ action: 'screenshot' })).details.ok, true);
  const result = await h.session.execute({ action: 'batch', screenshot: true, steps: [
    { action: 'move', x: 1, y: 1 }, { action: 'key', key: 'Return' },
  ] });
  assert.equal(result.details.ok, true);
  assert.equal(result.details.completed, 2);
  assert.equal(result.details.screenshot.width, 1280);
  assert.equal(result.content.filter(part => part.type === 'image').length, 1);
  const last = h.calls.findLast(call => call.file === '/usr/bin/import');
  assert.equal(last.file, '/usr/bin/import');
  assert.ok(last.args.includes('-window'));
});

test('windows and focus: case-insensitive unique match, and an ambiguous title lists candidates', async () => {
  const h = harness();
  const listed = await h.session.execute({ action: 'windows' });
  assert.equal(listed.details.ok, true);
  assert.equal(listed.details.windows.length, 2);
  assert.equal((await h.session.execute({ action: 'focus', title: 'term' })).details.ok, true);
  assert.ok(h.calls.some(call => call.args[0] === 'windowactivate' && call.args[1] === '111'));

  const ambiguous = harness({ windows: [
    { id: '111', title: 'Terminal A', position: { x: 0, y: 0 }, size: { width: 100, height: 100 } },
    { id: '222', title: 'Terminal B', position: { x: 0, y: 0 }, size: { width: 100, height: 100 } },
  ] });
  const result = await ambiguous.session.execute({ action: 'focus', title: 'terminal' });
  assert.equal(result.details.ok, false);
  assert.match(result.details.error, /expected one match, found 2/);
  assert.match(result.details.error, /"id":"111".*"id":"222"/);
});

test('screenshot reports its scale and maps later coordinates back', async () => {
  const h = harness({ screen: { width: 2560, height: 1600 } });
  const shot = await h.session.execute({ action: 'screenshot' });
  assert.equal(shot.details.ok, true);
  assert.deepEqual(shot.details.screenshot.origin, { x: 0, y: 0 });
  assert.equal(shot.details.screenshot.width, 1280);
  assert.equal(shot.details.screenshot.height, 800);
  assert.equal(shot.details.screenshot.scaleX, 0.5);
  const click = await h.session.execute({ action: 'click', x: 640, y: 400 });
  assert.equal(click.details.ok, true);
  assert.deepEqual(h.calls.find(call => call.args[0] === 'mousemove').args.slice(0, 3), ['mousemove', '1280', '800']);
});

test('region screenshots carry the region origin and crop size', async () => {
  const h = harness();
  const shot = await h.session.execute({ action: 'screenshot', region: { x: 300, y: 200, width: 640, height: 480 } });
  assert.equal(shot.details.ok, true);
  assert.deepEqual(shot.details.screenshot.origin, { x: 300, y: 200 });
  assert.equal(shot.details.screenshot.width, 640);
  assert.equal(shot.details.screenshot.height, 480);
  const click = await h.session.execute({ action: 'click', x: 100, y: 50 });
  assert.deepEqual(h.calls.filter(call => call.args[0] === 'mousemove').at(-1).args.slice(0, 3), ['mousemove', '400', '250']);
  const outside = await h.session.execute({ action: 'screenshot', region: { x: 1000, y: 700, width: 400, height: 200 } });
  assert.equal(outside.details.ok, false);
  assert.match(outside.details.error, /region: x \+ width and y \+ height must fit/);
});

test('the Wayland portal never claims input or window support', async () => {
  const env = { WAYLAND_DISPLAY: 'wayland-0', PATH: '/usr/bin' };
  const lookup = name => ({ convert: '/usr/bin/convert' })[name];
  const executor = async () => Buffer.alloc(0);
  const session = createComputerUseSession({ env, lookup, executor, now: () => 0 });
  const status = await session.execute({ action: 'status' });
  assert.equal(status.details.portal.screenshot, true);
  assert.equal(status.details.portal.input, false);
  assert.equal(status.details.portal.windows, false);
  assert.match(status.details.portal.inputReason, /X11/);
  const windows = await session.execute({ action: 'windows' });
  assert.equal(windows.details.ok, false);
  assert.match(windows.details.error, /requires X11/);
  const click = await session.execute({ action: 'click', x: 1, y: 1 });
  assert.equal(click.details.ok, false);
  assert.match(click.details.error, /requires X11/);
});

test('status reports x11 capabilities and the XWayland scope', async () => {
  const h = harness();
  const status = await h.session.execute({ action: 'status' });
  assert.equal(status.details.ok, true);
  assert.equal(status.details.backend, 'x11');
  assert.equal(status.details.x11.input, true);
  assert.equal(status.details.x11.screenshot, true);
  assert.equal(status.details.x11.scope, 'X11 display');

  const wayland = harness({ env: { ...x11Env, WAYLAND_DISPLAY: 'wayland-0' } });
  const scoped = await wayland.session.execute({ action: 'status' });
  assert.equal(scoped.details.backend, 'x11');
  assert.match(scoped.details.x11.scope, /XWayland windows only/);
});

test('a closed session refuses further actions', async () => {
  const h = harness();
  h.session.close();
  const result = await h.session.execute({ action: 'status' });
  assert.equal(result.details.ok, false);
  assert.match(result.details.error, /cancelled/);
});

test('window inspection overlaps at most four windows, skips closed ones and preserves order', async () => {
 let live=0, peak=0;
 const {session}=harness({executor:async (_,args)=>{
   if(args[0]==='search') return Buffer.from('1 2 3 4 5 6');
   if(args[0]==='getwindowname'){
     live++;peak=Math.max(peak,live);
     await new Promise(r=>setTimeout(r,args[1]==='1'?10:1));live--;
     if(args[1]==='2') throw Error('closed');
   }
   if(args[0]==='getwindowgeometry') return Buffer.from('Position: 0,0 (screen: 0)\n Geometry: 80x40\n');
   return Buffer.from('1');
 }});
 const result=await session.execute({action:'windows'});
 assert.equal(peak,4);
 assert.deepEqual(result.details.windows.map(w=>w.id),['1','3','4','5','6']);
});
