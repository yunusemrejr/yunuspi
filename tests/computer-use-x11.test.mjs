import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createComputerUseSession } from '../agent/extensions/lib/computer-use.ts';

const candidates = {
  xvfb: [path.join(homedir(), '.local/bin/Xvfb'), 'Xvfb'],
  xdotool: ['xdotool'],
  import: ['import'],
  convert: ['convert', 'magick'],
  python3: ['python3'],
};
const resolved = Object.fromEntries(Object.entries(candidates).map(([key, names]) => [key, names.map(name => {
  if (name.includes('/')) return existsSync(name) ? name : null;
  const found = spawnSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf8' });
  return found.status === 0 ? found.stdout.trim() : null;
}).find(Boolean) ?? null]));
const hasTk = resolved.python3 && spawnSync(resolved.python3, ['-I', '-c', 'import tkinter'], { stdio: 'ignore' }).status === 0;
const missing = Object.entries(resolved).filter(([, value]) => !value).map(([key]) => key);
if (!hasTk) missing.push('python3 tkinter');
const skip = missing.length ? `skipped: missing ${missing.join(', ')}` : false;

const CLIENT = `import sys, tkinter as tk
data, combo, ready = sys.argv[1:4]
root = tk.Tk()
root.title('Computer Use Test Entry')
root.geometry('500x300+30+40')
entry = tk.Entry(root, width=40)
entry.pack(padx=20, pady=20)
def save(_=None):
    with open(data, 'w') as f:
        f.write(entry.get())
def grab(_=None):
    entry.focus_force()
entry.bind('<KeyRelease>', save)
def switch(_):
    other = tk.Toplevel(root)
    other.title('Unrelated destination')
    other.geometry('320x150+600+40')
    field = tk.Entry(other)
    field.pack()
    def record(_):
        with open(data+'.other', 'w') as f:
            f.write(field.get())
    field.bind('<KeyRelease>', record)
    other.update()
    field.focus_force()
    open(data+'.switched', 'w').close()
entry.bind('<KeyRelease-z>', switch)
entry.bind('<Button-1>', grab)
root.bind('<Button-1>', grab)
def chord(_=None):
    with open(combo, 'a') as f:
        f.write('ctrl+s\\n')
    return 'break'
root.bind('<Control-s>', chord)
root.update()
entry.focus_force()
open(ready, 'w').write('ready')
root.mainloop()
`;

function freeDisplay() {
  for (let n = 90; n < 120; n++) {
    if (!existsSync(`/tmp/.X${n}-lock`) && !existsSync(`/tmp/.X11-unix/X${n}`)) return n;
  }
  throw new Error('no free X display in :90..:119');
}

async function waitFor(check, timeout = 10_000, interval = 100) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    try {
      const value = check();
      if (value) return value;
      last = value;
    } catch (error) { last = error; }
    await delay(interval);
  }
  throw new Error(`timed out waiting: ${last instanceof Error ? last.message : String(last)}`);
}

function pngSize(file) {
  const data = readFileSync(file);
  assert.equal(data.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', 'PNG signature');
  return { data, width: data.readUInt32BE(16), height: data.readUInt32BE(20) };
}

test('computer_use drives a real X server: windows, screenshots, click, type, key, batch', { skip, timeout: 90_000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cu-x11-'));
  const dataFile = path.join(dir, 'typed.txt');
  const comboFile = path.join(dir, 'combo.txt');
  const readyFile = path.join(dir, 'ready.txt');
  const imageFile = path.join(dir, 'screen.png');
  const clientScript = path.join(dir, 'client.py');
  writeFileSync(clientScript, CLIENT);
  chmodSync(clientScript, 0o644);
  writeFileSync(dataFile, '');
  writeFileSync(comboFile, '');

  const displayNumber = freeDisplay();
  const display = `:${displayNumber}`;
  let xvfb, client;
  const env = { ...process.env, DISPLAY: display, WAYLAND_DISPLAY: '', XDG_SESSION_TYPE: 'x11' };
  try {
    assert.notEqual(display, ':0');
    xvfb = spawn(resolved.xvfb, [display, '-screen', '0', '1280x800x24', '-screen', '1', '640x480x24', '-nolisten', 'tcp'], { env, stdio: 'ignore' });
    await waitFor(() => existsSync(`/tmp/.X11-unix/X${displayNumber}`), 10_000);
    await waitFor(() => spawnSync(resolved.xdotool, ['getdisplaygeometry'], { env, encoding: 'utf8' }).status === 0, 10_000);

    client = spawn(resolved.python3, ['-I', clientScript, dataFile, comboFile, readyFile], { env, stdio: 'ignore' });
    await waitFor(() => existsSync(readyFile), 10_000);

    // The tool's real code path, with the private DISPLAY in its environment.
    const session = createComputerUseSession({ env });
    try {
      const status = await session.execute({ action: 'status' });
      assert.equal(status.details.ok, true);
      assert.equal(status.details.backend, 'x11');
      assert.equal(status.details.x11.input, true);
      assert.equal(status.details.x11.screenshot, true);

      const listed = await session.execute({ action: 'windows' });
      assert.equal(listed.details.ok, true, listed.details.error);
      const target = listed.details.windows.find(window => window.title === 'Computer Use Test Entry');
      assert.ok(target, `client window not listed: ${JSON.stringify(listed.details.windows)}`);
      assert.equal(target.geometry.width, 500);
      assert.equal(target.geometry.height, 300);

      const screen = await session.execute({ action: 'screenshot' });
      assert.equal(screen.details.ok, true, screen.details.error);
      assert.deepEqual(screen.details.screenshot.origin, { x: 0, y: 0 });
      assert.equal(screen.details.screenshot.width, 1280);
      assert.equal(screen.details.screenshot.height, 800);
      const image = screen.content.find(part => part.type === 'image');
      assert.ok(image);
      writeFileSync(imageFile, Buffer.from(image.data, 'base64'));
      const png = pngSize(imageFile);
      assert.deepEqual([png.width, png.height], [1280, 800]);
      const deviation = Number(execFileSync(resolved.convert, [imageFile, '-colorspace', 'Gray', '-format', '%[fx:standard_deviation]', 'info:'], { encoding: 'utf8' }));
      assert.ok(deviation > 0.001, `screenshot looks blank (std deviation ${deviation})`);

      const windowShot = await session.execute({ action: 'screenshot', window: target.id });
      assert.equal(windowShot.details.ok, true, windowShot.details.error);
      assert.deepEqual(windowShot.details.screenshot.origin, { x: target.geometry.x, y: target.geometry.y });
      assert.equal(windowShot.details.screenshot.width, 500);
      assert.equal(windowShot.details.screenshot.height, 300);
      const windowImage = windowShot.content.find(part => part.type === 'image');
      writeFileSync(imageFile, Buffer.from(windowImage.data, 'base64'));
      const windowPng = pngSize(imageFile);
      assert.deepEqual([windowPng.width, windowPng.height], [500, 300]);

      // The click is inside the client window; its Binding focuses the Entry.
      const focused = await session.execute({ action: 'focus', title: 'computer use test' });
      assert.equal(focused.details.ok, true, focused.details.error);
      assert.equal((await session.execute({ action: 'screenshot' })).details.ok, true);
      assert.equal((await session.execute({ action: 'click', x: 100, y: 100 })).details.ok, true);
      assert.equal((await session.execute({ action: 'type', text: 'hello world' })).details.ok, true);
      await waitFor(() => readFileSync(dataFile, 'utf8') === 'hello world', 5_000);

      assert.equal((await session.execute({ action: 'key', key: 'ctrl+s' })).details.ok, true);
      await waitFor(() => readFileSync(comboFile, 'utf8').includes('ctrl+s'), 5_000);

      const region = await session.execute({ action: 'screenshot', region: { x: 0, y: 0, width: 640, height: 400 } });
      assert.equal(region.details.ok, true, region.details.error);
      assert.deepEqual(region.details.screenshot.origin, { x: 0, y: 0 });
      assert.equal(region.details.screenshot.width, 640);
      assert.equal(region.details.screenshot.height, 400);
      writeFileSync(dataFile, '');
      assert.equal((await session.execute({ action: 'click', x: 100, y: 100 })).details.ok, true);
      assert.equal((await session.execute({ action: 'type', text: 'region text' })).details.ok, true);
      await waitFor(() => readFileSync(dataFile, 'utf8').includes('region text'), 5_000);

      const batch = await session.execute({ action: 'batch', screenshot: true, steps: [
        { action: 'move', x: 100, y: 100 },
        { action: 'click', x: 100, y: 100 },
        { action: 'type', text: ' batch' },
      ] });
      assert.equal(batch.details.ok, true, batch.details.error);
      assert.equal(batch.details.completed, 3);
      assert.equal(batch.details.screenshot.width, 1280);
      assert.equal(batch.details.screenshot.height, 800);
      assert.equal(batch.content.filter(part => part.type === 'image').length, 1);
      await waitFor(() => readFileSync(dataFile, 'utf8').includes('batch'), 5_000);
      assert.ok(batch.details.inputActions <= batch.details.inputLimit);

      // The first key changes focus while the same type command is in flight.
      const interrupted = await session.execute({ action: 'type', text: 'z' + 'x'.repeat(50) });
      await waitFor(() => existsSync(dataFile + '.switched'));
      assert.equal(interrupted.details.ok, false);
      assert.match(interrupted.details.error, /active window changed/);
      assert.equal(existsSync(dataFile + '.other'), false, 'no keystroke reached the other window');

      const secondEnv = { ...env, DISPLAY: display + '.1' };
      const second = createComputerUseSession({ env: secondEnv });
      try {
        const view = await second.execute({ action: 'screenshot' });
        assert.equal(view.details.screenshot.width, 640);
        assert.equal((await second.execute({ action:'type', text:'wrong screen' })).details.ok, false);
        assert.equal((await second.execute({ action:'move', x:600, y:400 })).details.ok, true);
        const pointer = execFileSync(resolved.xdotool, ['getmouselocation', '--shell'], { env: secondEnv, encoding: 'utf8' });
        assert.match(pointer, /^SCREEN=1$/m);
        assert.match(pointer, /^X=600$/m);
        assert.match(pointer, /^Y=400$/m);
      } finally { second.close(); }
    } finally {
      session.close();
    }
  } finally {
    if (client && client.exitCode === null) {
      client.kill('SIGKILL');
      await waitFor(() => client.exitCode !== null || client.signalCode !== null, 5_000).catch(() => {});
    }
    if (xvfb && xvfb.exitCode === null) {
      xvfb.kill('SIGTERM');
      await waitFor(() => xvfb.exitCode !== null || xvfb.signalCode !== null, 5_000).catch(() => xvfb.kill('SIGKILL'));
    }
    if (existsSync(`/tmp/.X${displayNumber}-lock`)) {
      const lock = readFileSync(`/tmp/.X${displayNumber}-lock`, 'utf8').trim();
      if (xvfb && String(xvfb.pid) === lock) rmSync(`/tmp/.X${displayNumber}-lock`, { force: true });
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
