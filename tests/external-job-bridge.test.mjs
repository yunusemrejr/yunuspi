import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { serviceExternalJobBridgeRequests } from '../agent/extensions/pi-subagents/src/runs/shared/external-job-bridge.ts';
import { processStartKey } from '../agent/extensions/pi-subagents/src/missions/process-start.ts';

const request = id => ({ id, operation: 'start', provider: 'fixture', createdAt: Date.now(), start: { prompt: 'x' } });

/** A dispatch claim as claimDispatchRequest writes it, owned by a process that is alive. */
function claim(dir, id, processStartIdentity) {
  const claimDir = path.join(dir, 'external-job-requests', `${id}.claim`);
  fs.mkdirSync(claimDir, { recursive: true });
  fs.writeFileSync(path.join(claimDir, 'owner.json'), JSON.stringify({ version: 1, pid: process.pid, hostname: os.hostname(), claimedAt: Date.now(), processStartIdentity }));
  fs.writeFileSync(path.join(claimDir, 'request.json'), JSON.stringify(request(id)));
  return claimDir;
}
const response = (dir, id) => { try { return JSON.parse(fs.readFileSync(path.join(dir, 'external-job-responses', `${id}.json`), 'utf8')); } catch { return undefined; } };

test('a sweep leaves a dispatch of a live owner alone and recovers one whose pid was reused', { skip: !processStartKey(process.pid, false) && 'needs a process start identity' }, t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'external-job-bridge-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  claim(dir, 'live', processStartKey(process.pid, false));
  claim(dir, 'reused', 'linux:1');
  serviceExternalJobBridgeRequests(dir);
  assert.equal(response(dir, 'live'), undefined, 'the owner is still working on it');
  assert.ok(response(dir, 'reused'), 'its owner is gone, so the waiting run gets an answer');
});
