// Parent death for detached children: a child recorded in the owner record
// dies with a SIGKILLed parent, a live parent keeps it, unknown values never
// record or kill, and a job the owner never recorded is not touched.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = path.resolve(import.meta.dirname, '..');
const ownerModule = pathToFileURL(path.join(root, 'agent/extensions/lib/process-owner.ts')).href;
const owner = await import(ownerModule);
const linux = process.platform === 'linux';

// The parent starts one detached sleeper, records its group only when RECORD=1,
// prints the sleeper's pid and then waits, like a session that is still running.
const PARENT = `
const { spawn } = await import('node:child_process');
const owner = await import(process.env.OWNER_MODULE);
const child = spawn('sleep', ['120'], { detached: true, stdio: 'ignore' });
child.unref();
if (process.env.RECORD === '1') owner.ownProcessGroup(child.pid);
process.stdout.write(child.pid + '\\n');
setInterval(() => {}, 1000);
`;

function startParent(dir, record) {
  return spawn(process.execPath, ['--input-type=module', '-e', PARENT], {
    env: { ...process.env, OWNER_MODULE: ownerModule, PI_OWNER_DIR: dir, RECORD: record },
    stdio: ['ignore', 'pipe', 'ignore'],
  });
}

function firstLine(proc, ms = 8000) {
  return new Promise((resolve, reject) => {
    let text = '';
    const timer = setTimeout(() => reject(new Error('parent did not report its child')), ms);
    proc.stdout.on('data', (chunk) => {
      text += chunk;
      if (!text.includes('\n')) return;
      clearTimeout(timer);
      resolve(Number(text.split('\n')[0]));
    });
    proc.once('exit', (code) => { clearTimeout(timer); reject(new Error(`parent exited early with ${code}`)); });
  });
}

/** Live members of a process group; zombies count as gone. */
function groupMembers(pgid) {
  const ps = spawnSync('ps', ['-axo', 'pid=,pgid=,stat='], { encoding: 'utf8', timeout: 2000 });
  return ps.stdout.split('\n').filter((line) => {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)/.exec(line);
    return match && Number(match[2]) === pgid && !match[3].startsWith('Z');
  });
}

async function waitFor(check, ms) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) return false;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return true;
}

function cleanup(proc, pgid, dir) {
  try { proc?.kill('SIGKILL'); } catch { /* already gone */ }
  if (pgid) try { process.kill(-pgid, 'SIGKILL'); } catch { /* already gone */ }
  fs.rmSync(dir, { recursive: true, force: true });
}

test('SIGKILL of the parent takes its recorded detached child group down', { skip: !linux }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parent-death-'));
  let parent, pgid;
  try {
    parent = startParent(dir, '1');
    pgid = await firstLine(parent);
    assert.ok(groupMembers(pgid).length > 0, 'the sleeper runs before the parent dies');
    const record = fs.readFileSync(path.join(dir, String(parent.pid)), 'utf8');
    assert.ok(record.includes(`${pgid} `), 'the owner record lists the child group');
    parent.kill('SIGKILL');
    assert.ok(await waitFor(() => groupMembers(pgid).length === 0, 6000), 'the group is gone within 6 s of the parent SIGKILL');
  } finally {
    cleanup(parent, pgid, dir);
  }
});

test('a child whose parent is alive keeps running', { skip: !linux }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parent-death-'));
  let parent, pgid;
  try {
    parent = startParent(dir, '1');
    pgid = await firstLine(parent);
    await new Promise((resolve) => setTimeout(resolve, 2500));
    assert.ok(groupMembers(pgid).length > 0, 'the group survives while its parent lives');
  } finally {
    cleanup(parent, pgid, dir);
  }
});

test('unknown values never record a group, so nothing can be killed for them', { skip: !linux }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parent-death-'));
  const saved = process.env.PI_OWNER_DIR;
  process.env.PI_OWNER_DIR = dir;
  try {
    owner.ownProcessGroup(undefined);
    owner.ownProcessGroup(0);
    owner.ownProcessGroup(Number.NaN);
    owner.ownProcessGroup(999_999_999);
    assert.deepEqual(fs.readdirSync(dir), [], 'no owner record is written for unknown pids');
  } finally {
    if (saved === undefined) delete process.env.PI_OWNER_DIR; else process.env.PI_OWNER_DIR = saved;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a detached job the owner never recorded survives its parent SIGKILL', { skip: !linux }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parent-death-'));
  let parent, pgid;
  try {
    parent = startParent(dir, '0');
    pgid = await firstLine(parent);
    parent.kill('SIGKILL');
    await new Promise((resolve) => setTimeout(resolve, 3500));
    assert.ok(groupMembers(pgid).length > 0, 'an unrecorded group is not signalled');
    assert.deepEqual(fs.readdirSync(dir), [], 'no owner record was written');
  } finally {
    cleanup(parent, pgid, dir);
  }
});
