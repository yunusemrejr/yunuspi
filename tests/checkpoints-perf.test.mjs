import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "checkpoints-perf-"));
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.PI_CODING_AGENT_DIR = path.join(home, "agent");
const { defaultState, readState, writeState, scheduleWriteState, flushPendingState } = await import("../agent/extensions/checkpoints.ts");
test.after(() => fs.rmSync(home, { recursive: true, force: true }));

test("bursts schedule without synchronous fsync and coalesce to the latest snapshot", async () => {
  const original = fs.fsyncSync;
  let syncs = 0;
  fs.fsyncSync = (...args) => { syncs++; return original(...args); };
  try {
    for (let i = 1; i <= 500; i++) scheduleWriteState({ ...defaultState("burst"), verifyStrikes: i });
    assert.equal(syncs, 0);
    await flushPendingState("burst");
    assert.equal(readState("burst").verifyStrikes, 500);
    assert.equal(syncs, 0);
  } finally { fs.fsyncSync = original; }
});

test("a synchronous write wins over a rename already submitted", async () => {
  const original = fs.promises.rename;
  let started;
  let release;
  const renameStarted = new Promise((resolve) => { started = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  fs.promises.rename = async (...args) => { started(); await gate; return original(...args); };
  try {
    scheduleWriteState({ ...defaultState("race"), verifyStrikes: 1 });
    const flushing = flushPendingState("race");
    await renameStarted;
    writeState({ ...defaultState("race"), verifyStrikes: 2 });
    release();
    await flushing;
    assert.equal(readState("race").verifyStrikes, 2);
  } finally { release(); fs.promises.rename = original; }
});

test("durable flush writes dirty state immediately", async () => {
  const original = fs.fsyncSync;
  let syncs = 0;
  fs.fsyncSync = (...args) => { syncs++; return original(...args); };
  try {
    scheduleWriteState({ ...defaultState("durable"), editsSinceCommand: 7 });
    await flushPendingState("durable", true);
    assert.equal(readState("durable").editsSinceCommand, 7);
    assert.ok(syncs > 0, "durable writer syncs the file");
  } finally { fs.fsyncSync = original; }
});

test("debounce persists automatically and recovers a deleted state directory", async () => {
  fs.rmSync(path.join(home, ".pi", "checkpoints"), { recursive: true, force: true });
  scheduleWriteState({ ...defaultState("recovered"), verifyStrikes: 3 });
  const deadline = Date.now() + 3000;
  while (readState("recovered").verifyStrikes !== 3 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.equal(readState("recovered").verifyStrikes, 3);
});
