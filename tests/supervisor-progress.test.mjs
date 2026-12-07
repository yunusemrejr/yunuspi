import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const channel = await import("../agent/extensions/pi-subagents/src/intercom/native-supervisor-channel.ts");
const { TEMP_ROOT_DIR } = await import("../agent/extensions/pi-subagents/src/shared/types.ts");

test("a waiting parent's model never receives a child's progress note after the result", async (t) => {
  const session = `progress-${process.pid}-${Date.now()}`;
  const dir = path.join(TEMP_ROOT_DIR, "supervisor-channels", session);
  fs.mkdirSync(path.join(dir, "requests"), { recursive: true, mode: 0o700 });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const request = (id, runId) => fs.writeFileSync(path.join(dir, "requests", `${id}.json`), JSON.stringify({
    type: "subagent.supervisor.request", id, createdAt: Date.now(), reason: "progress_update", message: `UPDATE ${id}`,
    expectsReply: false, runId, agent: "taste", childIndex: 0, orchestratorSessionId: session,
  }));
  const sent = [], shown = [];
  const state = { currentSessionId: session, foregroundControls: new Map([["waiting", {}]]), foregroundRuns: new Map(), asyncJobs: new Map(),
    lastUiContext: { hasUI: true, ui: { notify: (text) => shown.push(text) }, sessionManager: { getSessionId: () => session, getSessionFile: () => undefined } } };
  const native = channel.createNativeSupervisorChannel({ registerTool() {}, getAllTools: () => [], sendMessage: (message) => sent.push(message) }, state);
  t.after(() => native.dispose());
  request("foreground", "waiting");
  request("background", "elsewhere");
  native.start();
  native.activateTransport();
  for (let i = 0; i < 80 && (!sent.length || !shown.length); i++) await delay(100);
  assert.deepEqual(sent.map((message) => message.details.id), ["background"]);
  assert.equal(shown.length, 1);
  assert.match(shown[0], /UPDATE foreground/);
});
