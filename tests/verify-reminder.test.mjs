import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "verify-reminder-"));
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.PI_CODING_AGENT_DIR = path.join(home, "agent");
delete process.env.PI_SUBAGENT_CHILD;
const { default: checkpoints } = await import("../agent/extensions/checkpoints.ts");
test.after(() => fs.rmSync(home, { recursive: true, force: true }));

test("the reminder to verify an unchecked change is in the request it starts", async () => {
  const cwd = path.join(home, "work");
  fs.mkdirSync(cwd);
  execFileSync("git", ["init", "-q", cwd]);
  const handlers = new Map(), sent = [], entries = [];
  const pi = new Proxy({
    on: (name, handler) => handlers.set(name, [...(handlers.get(name) ?? []), handler]),
    sendMessage: async (message, options) => { sent.push({ message, options }); },
    appendEntry: (customType, data) => entries.push({ type: "custom", customType, data }),
    getActiveTools: () => ["read", "write", "bash"],
    getAllTools: () => [],
    events: { on: () => () => {}, emit() {} },
  }, { get: (target, name) => target[name] ?? (() => undefined) });
  checkpoints(pi);
  const ctx = {
    cwd, hasUI: false, isIdle: () => true, hasPendingMessages: () => false, ui: { setStatus() {}, notify() {} },
    sessionManager: { getSessionId: () => "verify", getSessionFile: () => undefined, getBranch: () => entries, getEntries: () => entries, getLeafId: () => null },
  };
  const emit = async (name, event) => { for (const handler of handlers.get(name) ?? []) await handler({ type: name, ...event }, ctx); };

  await emit("session_start", { reason: "startup" });
  await emit("input", { source: "interactive", text: "write v1 to b.txt" });
  const call = { toolName: "write", toolCallId: "w1", input: { path: path.join(cwd, "b.txt"), content: "v1\n" } };
  await emit("tool_call", call);
  fs.writeFileSync(call.input.path, call.input.content);
  await emit("tool_result", { ...call, content: [{ type: "text", text: "Successfully wrote" }], isError: false, details: {} });
  await emit("agent_settled", {});

  const reminder = sent.find(({ message }) => /no check has passed since/.test(message.content));
  assert.ok(reminder, "a changed file with no check after it asks for one");
  assert.equal(reminder.options.triggerTurn, true, "it pays for a request of its own");

  let messages = [
    { role: "user", content: "write v1 to b.txt", timestamp: 1 },
    { role: "assistant", content: [{ type: "text", text: "b.txt holds v1." }], stopReason: "stop", timestamp: 2 },
    { role: "custom", ...reminder.message, timestamp: 3 },
  ];
  for (const handler of handlers.get("context") ?? []) messages = (await handler({ type: "context", messages }, ctx))?.messages ?? messages;
  // Without it the request ends with the model's own answer: a turn with nothing to do, which some providers refuse.
  assert.ok(messages.some(message => message.role === "custom" && /no check has passed since/.test(message.content)), "the model is given the reminder");
});
