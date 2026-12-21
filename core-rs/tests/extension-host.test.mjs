// The extension host against a scripted core: a child process speaking docs/EXTENSION-HOST.md over its
// standard input and output. Small fixture extensions cover the protocol; one last test loads the real
// extensions of this repository from a scratch copy. All content is synthetic.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const hostScript = path.join(root, "core-rs/host/extension-host.mjs");
const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "yp-host-")));
after(() => fs.rmSync(scratch, { recursive: true, force: true }));

const FIXTURES = {
  // Sorted first: its handlers throw, and the extension after it must still run.
  "a-throws.js": `export default function (pi) {
  pi.on("tool_call", () => { throw new Error("handler failed on purpose"); });
  pi.on("input", () => { throw new Error("input handler failed on purpose"); });
}`,
  "b-main.js": `export default function (pi) {
  pi.registerTool({
    name: "fx_echo", label: "Echo", description: "Echo the text back", promptSnippet: "Echo the given text back", promptGuidelines: ["Use fx_echo only for fixtures."], parameters: { type: "object", properties: { text: { type: "string" } } },
    async execute(_id, params, _signal, onUpdate) {
      onUpdate({ content: [{ type: "text", text: "half" }] });
      onUpdate({ content: [{ type: "text", text: "most" }] });
      return { content: [{ type: "text", text: "echo:" + params.text }], details: { done: true } };
    },
  });
  pi.registerTool({
    name: "fx_slow", label: "Slow", description: "Wait until aborted", parameters: { type: "object", properties: {} },
    execute(_id, _params, signal) {
      return new Promise((resolve) => signal.addEventListener("abort", () => resolve({ content: [{ type: "text", text: "stopped" }], details: { aborted: true } }), { once: true }));
    },
  });
  pi.registerCommand("fx-run", { description: "Append an entry", handler: async (args) => { pi.appendEntry("fx-ran", { args }); } });
  pi.registerCommand("fx-read", {
    description: "Append what the session copy shows",
    handler: async (_args, ctx) => {
      pi.appendEntry("fx-read", {
        branch: ctx.sessionManager.getBranch().map((entry) => entry.id), leaf: ctx.sessionManager.getLeafId(),
        sessionId: ctx.sessionManager.getSessionId(), tools: pi.getActiveTools(), model: ctx.model?.id, idle: ctx.isIdle(), thinking: pi.getThinkingLevel(),
      });
    },
  });
  pi.registerCommand("fx-act", {
    description: "Act on the session",
    handler: async () => {
      pi.sendMessage({ customType: "fx-msg", content: "hello", display: false }, { deliverAs: "nextTurn" });
      pi.sendUserMessage("from extension", { deliverAs: "followUp" });
      pi.setActiveTools(["read"]);
      pi.setThinkingLevel("high");
    },
  });
  pi.registerCommand("fx-ask", { description: "Ask", handler: async (_args, ctx) => { pi.appendEntry("fx-picked", { value: await ctx.ui.select("Pick one", ["a", "b"]) }); } });
  pi.registerCommand("fx-wait", { description: "Ask with a timeout", handler: async (_args, ctx) => { pi.appendEntry("fx-waited", { value: await ctx.ui.confirm("Sure?", "really", { timeout: 60 }) }); } });
  pi.registerFlag("fx-flag", { type: "boolean", description: "A flag" });
  pi.on("tool_call", (event) => {
    if (event.toolName === "bash" && String(event.input.command).includes("rm ")) return { block: true, reason: "no rm" };
    event.input.seenByFixture = true;
  });
  pi.on("tool_result", () => ({ details: { merged: true } }));
  pi.on("context", (event) => ({ messages: [...event.messages, { role: "user", content: "ctx-b", timestamp: 0 }] }));
  pi.on("input", (event) => {
    if (event.text === "drop me") return { action: "handled" };
    if (event.text.startsWith("up:")) return { action: "transform", text: event.text.slice(3).toUpperCase() };
  });
  pi.on("before_agent_start", () => ({ systemPrompt: "changed prompt", message: { customType: "fx-note", content: "hi", display: false } }));
  // Adds to the preparation in place, as the plan and memory extensions do.
  pi.on("session_before_compact", (event) => {
    if (event.reason === "manual") event.preparation.messagesToSummarize.push({ role: "user", content: "PLAN", timestamp: 0 });
    // The branch comes from the host's copy of the session, not from the core.
    if (event.reason === "overflow") event.preparation.messagesToSummarize.push({ role: "user", content: event.branchEntries.map((entry) => entry.id).join(","), timestamp: 0 });
  });
}`,
  // Reads the theme in a handler, as the real extensions do through ctx.ui.theme.
  "d-theme.js": `export default function (pi) {
  pi.on("turn_end", (_event, ctx) => { ctx.ui.notify("themed:" + ctx.ui.theme.fg("accent", "x"), "info"); });
}`,
  "c-second.js": `export default function (pi) {
  pi.on("context", (event) => ({ messages: [...event.messages, { role: "user", content: "ctx-c:" + event.messages.length, timestamp: 0 }] }));
}`,
};

function writeAgentDir(dir) {
  fs.mkdirSync(path.join(dir, "extensions"), { recursive: true });
  fs.mkdirSync(path.join(dir, "prompts"), { recursive: true });
  for (const [name, source] of Object.entries(FIXTURES)) fs.writeFileSync(path.join(dir, "extensions", name), source);
  fs.writeFileSync(path.join(dir, "prompts", "greet.md"), "---\ndescription: Greet someone\n---\nHello $1, welcome.\n");
}

/** The Rust core, played by the test: one host process, JSONL both ways. */
class ScriptedCore {
  constructor({ agentDir, cwd }) {
    this.nextId = 1;
    this.waiting = new Map();
    this.notes = [];
    this.noteWaiters = [];
    this.hostRequests = [];
    this.handlers = new Map();
    this.stderr = "";
    this.child = spawn(process.execPath, [hostScript], {
      cwd,
      env: { ...process.env, PI_CODING_AGENT_DIR: agentDir, PI_WORKING_NOTES: "off", PI_OFFLINE: "1" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child.stderr.on("data", (chunk) => { this.stderr += chunk; });
    let buffered = "";
    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (chunk) => {
      buffered += chunk;
      for (let at = buffered.indexOf("\n"); at >= 0; at = buffered.indexOf("\n")) {
        this.#line(buffered.slice(0, at));
        buffered = buffered.slice(at + 1);
      }
    });
    this.exited = new Promise((resolve) => this.child.on("exit", (code) => resolve(code)));
  }

  #line(line) {
    const message = JSON.parse(line);
    if (message.t === "res") {
      this.waiting.get(message.id)?.(message);
      this.waiting.delete(message.id);
    } else if (message.t === "note") {
      this.notes.push(message);
      for (const waiter of [...this.noteWaiters]) waiter(message);
    } else if (message.t === "req") {
      this.hostRequests.push(message);
      const handler = this.handlers.get(message.m);
      Promise.resolve(handler ? handler(message.p, message) : {}).then(
        (value) => this.#send({ t: "res", id: message.id, ok: true, v: value ?? {} }),
        (error) => this.#send({ t: "res", id: message.id, ok: false, e: String(error) }),
      );
    }
  }

  #send(frame) {
    this.child.stdin.write(`${JSON.stringify(frame)}\n`);
  }

  /** Request and wait for the answer; returns the whole answer frame. */
  call(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve) => {
      this.waiting.set(id, resolve);
      this.#send({ t: "req", id, m: method, p: params });
    });
  }

  /** Request that must succeed. */
  async ask(method, params = {}) {
    const answer = await this.call(method, params);
    assert.equal(answer.ok, true, `${method} failed: ${answer.e}\n${this.stderr}`);
    return answer.v;
  }

  start(method, params = {}) {
    const id = this.nextId++;
    const done = new Promise((resolve) => this.waiting.set(id, resolve));
    this.#send({ t: "req", id, m: method, p: params });
    return { id, done };
  }

  notify(method, params = {}) {
    this.#send({ t: "note", m: method, p: params });
  }

  /** The first notice (already received or still to come) that matches. */
  note(method, test = () => true) {
    const found = this.notes.find((note) => note.m === method && test(note.p));
    if (found) return Promise.resolve(found.p);
    return new Promise((resolve) => {
      const waiter = (note) => {
        if (note.m !== method || !test(note.p)) return;
        this.noteWaiters.splice(this.noteWaiters.indexOf(waiter), 1);
        resolve(note.p);
      };
      this.noteWaiters.push(waiter);
    });
  }

  async stop() {
    this.child.stdin.end();
    const killer = setTimeout(() => this.child.kill("SIGKILL"), 5000);
    await this.exited;
    clearTimeout(killer);
  }
}

/** A core on its own agent directory for one test; the host is stopped whatever the test does. */
async function withCore(agentDir, run) {
  const core = new ScriptedCore({ agentDir, cwd: scratch });
  try {
    await run(core);
  } finally {
    await core.stop();
  }
}

const HELLO = (extra = {}) => ({
  protocol: 1, version: "test", mode: "rpc", hasUI: true, desktop: false, flags: {}, cwd: scratch, sessionFile: "", ...extra,
});

const entry = (id, parentId, text, role = "user") => ({
  type: "message", id, parentId, timestamp: "2026-12-07T10:00:00.000Z", message: { role, content: [{ type: "text", text }], timestamp: 1 },
});
const SESSION = {
  header: { type: "session", version: 3, id: "session-one", timestamp: "2026-12-07T10:00:00.000Z", cwd: scratch },
  entries: [entry("e1", null, "first"), entry("e2", "e1", "second", "assistant")],
  leafId: "e2",
  file: path.join(scratch, "session-one.jsonl"),
};

describe("extension host with fixture extensions", () => {
  const agentDir = path.join(scratch, "agent-fixture");
  let core;
  let hello;

  before(async () => {
    writeAgentDir(agentDir);
    core = new ScriptedCore({ agentDir, cwd: scratch });
    hello = await core.ask("hello", HELLO());
    core.notify("session", SESSION);
    core.notify("state", { model: { provider: "fx", id: "fx-model" }, thinkingLevel: "low", activeTools: ["read", "fx_echo"], idle: true });
    await core.ask("emit", { event: { type: "session_start", reason: "startup" } });
  });
  after(() => core?.stop());

  test("hello lists the extension tools, commands and flags and reports no load errors", () => {
    assert.deepEqual(hello.tools.map((tool) => tool.name).sort(), ["fx_echo", "fx_slow"]);
    assert.equal(hello.tools.find((tool) => tool.name === "fx_echo").description, "Echo the text back");
    assert.deepEqual(hello.commands.filter((command) => command.source === "extension" && command.name !== "llama").map((command) => command.name).sort(), ["fx-act", "fx-ask", "fx-read", "fx-run", "fx-wait"]);
    assert.ok(hello.commands.some((command) => command.source === "prompt" && command.name === "greet"));
    assert.deepEqual(hello.flags.map((flag) => flag.name), ["fx-flag"]);
    assert.deepEqual(hello.errors, []);
  });

  test("a tool_call handler can block, and a handler that throws is reported while the others still run", async () => {
    const blocked = await core.ask("emit", { event: { type: "tool_call", toolName: "bash", toolCallId: "c1", input: { command: "rm -rf x" } } });
    assert.equal(blocked.block, true);
    assert.equal(blocked.reason, "no rm");
    const failure = await core.note("extension_error", (p) => p.event === "tool_call");
    assert.match(failure.error, /handler failed on purpose/);
    assert.match(failure.extensionPath, /a-throws\.js$/);
  });

  test("ctx.ui.theme works in a handler when the core has a UI", async () => {
    core.hostRequests.length = 0;
    await core.ask("emit", { event: { type: "turn_end", turnIndex: 0, message: { role: "assistant", content: [], timestamp: 1 }, toolResults: [] } });
    const shown = core.hostRequests.find((request) => request.m === "ui" && request.p.method === "notify");
    assert.ok(shown, `the handler read the theme; stderr ${core.stderr}`);
    assert.match(shown.p.message, /^themed:.*x/s);
    assert.equal(core.notes.some((note) => note.m === "extension_error" && note.p.event === "turn_end"), false);
  });

  test("tool_call returns the input as the handlers changed it", async () => {
    const answer = await core.ask("emit", { event: { type: "tool_call", toolName: "read", toolCallId: "c2", input: { path: "a.txt" } } });
    assert.notEqual(answer.block, true);
    assert.deepEqual(answer.input, { path: "a.txt", seenByFixture: true });
  });

  test("tool_result fields merge: a handler's details replace, the other fields keep the event's values", async () => {
    const answer = await core.ask("emit", {
      event: { type: "tool_result", toolName: "read", toolCallId: "c3", input: {}, content: [{ type: "text", text: "x" }], details: { old: 1 }, isError: false },
    });
    assert.deepEqual(answer.details, { merged: true });
    assert.deepEqual(answer.content, [{ type: "text", text: "x" }]);
    assert.equal(answer.isError, false);
  });

  test("context handlers chain in extension order", async () => {
    const answer = await core.ask("emit", { event: { type: "context", messages: [{ role: "user", content: "start", timestamp: 0 }] } });
    assert.deepEqual(answer.messages.map((message) => message.content), ["start", "ctx-b", "ctx-c:2"]);
  });

  test("session_before_compact: what a handler added to the preparation goes back, and nothing goes back when nothing changed", async () => {
    const preparation = { firstKeptEntryId: "e2", messagesToSummarize: [{ role: "user", content: "old", timestamp: 0 }], turnPrefixMessages: [], isSplitTurn: false, tokensBefore: 10 };
    const changed = await core.ask("emit", { event: { type: "session_before_compact", reason: "manual", preparation: structuredClone(preparation), branchEntries: [], willRetry: false } });
    assert.deepEqual(changed.preparation.messagesToSummarize.map((message) => message.content), ["old", "PLAN"]);
    assert.deepEqual(changed.preparation.turnPrefixMessages, []);
    const untouched = await core.ask("emit", { event: { type: "session_before_compact", reason: "threshold", preparation: structuredClone(preparation), branchEntries: [], willRetry: false } });
    assert.equal(untouched.preparation, undefined);
    const branch = await core.ask("emit", { event: { type: "session_before_compact", reason: "overflow", preparation: structuredClone(preparation), willRetry: true } });
    assert.deepEqual(branch.preparation.messagesToSummarize.at(-1).content, "e1,e2");
  });

  test("handlers: says whether an event has one", async () => {
    assert.deepEqual(await core.ask("handlers", { event: "session_before_compact" }), { has: true });
    assert.deepEqual(await core.ask("handlers", { event: "session_before_nothing" }), { has: false });
    await assert.rejects(core.ask("handlers", {}), /needs an event name/);
  });

  test("input: handled, transform, template expansion and an extension command", async () => {
    assert.deepEqual(await core.ask("input", { text: "drop me", source: "rpc" }), { action: "handled" });
    assert.deepEqual(await core.ask("input", { text: "up:shout", source: "rpc" }), { action: "continue", text: "SHOUT" });
    const templated = await core.ask("input", { text: "/greet Ada", source: "rpc" });
    assert.equal(templated.action, "continue");
    assert.equal(templated.template, "greet");
    assert.match(templated.text, /^Hello Ada, welcome\./);
    assert.deepEqual(await core.ask("input", { text: "plain text", source: "rpc" }), { action: "continue", text: "plain text" });
    // The throwing input handler of the first extension was skipped, not fatal.
    assert.match((await core.note("extension_error", (p) => p.event === "input")).error, /input handler failed/);
  });

  test("acceptedRequests correlates by requestId and cleans up on cancel_request", async () => {
    const { ExtensionHost } = await import("../host/host.mjs");
    const tagged = [];
    const sent = [];
    const host = new ExtensionHost({ write: (line) => sent.push(JSON.parse(line)) });
    host.core = {
      tagGuardianRequestMessage: (msg, meta) => tagged.push({ msg, meta }),
      expandPromptTemplate: (text) => text,
      parseSlashCommand: () => undefined,
    };
    host.manager = { getSessionId: () => "sess-1" };
    const cancelled = [];
    host.session = {
      extensionRunner: { hasHandlers: () => false, emit: async () => ({}) },
      promptTemplates: [],
      _tryExecuteExtensionCommand: async () => false,
      _guardian: {
        ownerId: "g-1",
        noteInput: () => {},
        acceptRequest: () => {},
        cancelRequest: (id) => cancelled.push(id),
        observeAgentEvent: async () => {},
      },
    };
    const sendReq = (id, m, p) => {
      host.receive(JSON.stringify({ t: "req", id, m, p }));
    };
    sendReq(1, "input", { text: "first", source: "rpc", requestId: "req-a" });
    sendReq(2, "input", { text: "second", source: "rpc", requestId: "req-b" });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(host.acceptedRequests.has("req-a"), true);
    assert.equal(host.acceptedRequests.has("req-b"), true);
    // Cancel req-a before it starts; req-b stays intact and matches out-of-order.
    host.receive(JSON.stringify({ t: "note", m: "cancel_request", p: { requestId: "req-a" } }));
    assert.equal(host.acceptedRequests.has("req-a"), false);
    assert.deepEqual(cancelled, ["req-a"]);
    assert.equal(host.acceptedRequests.has("req-b"), true);
    sendReq(3, "emit", {
      event: {
        type: "message_start",
        requestId: "req-b",
        message: { role: "user", content: [{ type: "text", text: "second" }], timestamp: 1 },
      },
    });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(host.acceptedRequests.has("req-b"), false);
    assert.equal(tagged.length, 1);
    assert.equal(tagged[0].meta.requestId, "req-b");
    host.close();
  });

  test("a command appends an entry that reaches the core, and later reads see it in the copy", async () => {
    core.hostRequests.length = 0;
    assert.deepEqual(await core.ask("input", { text: "/fx-run alpha", source: "rpc" }), { action: "handled" });
    const appended = core.hostRequests.find((request) => request.m === "append_entry");
    assert.ok(appended, "append_entry reached the core");
    assert.equal(appended.p.entry.type, "custom");
    assert.equal(appended.p.entry.customType, "fx-ran");
    assert.deepEqual(appended.p.entry.data, { args: "alpha" });
    assert.equal(appended.p.entry.parentId, "e2");

    core.hostRequests.length = 0;
    await core.ask("input", { text: "/fx-read", source: "rpc" });
    const read = core.hostRequests.find((request) => request.m === "append_entry").p.entry.data;
    assert.deepEqual(read.branch, ["e1", "e2", appended.p.entry.id], "the provisional copy is in the branch");
    assert.equal(read.leaf, appended.p.entry.id);
    assert.equal(read.sessionId, "session-one");
    assert.deepEqual(read.tools, ["read", "fx_echo"]);
    assert.equal(read.model, "fx-model");
    assert.equal(read.idle, true);
    assert.equal(read.thinking, "low");
  });

  test("the core's entry notice replaces the provisional copy and entries and leaf follow the notices", async () => {
    core.hostRequests.length = 0;
    await core.ask("input", { text: "/fx-run beta", source: "rpc" });
    const provisional = core.hostRequests.find((request) => request.m === "append_entry").p.entry;
    core.notify("entry", { entry: { ...provisional, parentId: "e2" } });
    core.notify("entry", { entry: entry("e9", provisional.id, "next") });
    core.notify("state", { idle: false });
    core.hostRequests.length = 0;
    await core.ask("input", { text: "/fx-read", source: "rpc" });
    const read = core.hostRequests.find((request) => request.m === "append_entry").p.entry.data;
    assert.equal(read.branch.filter((id) => id === provisional.id).length, 1);
    assert.equal(read.branch.at(-1), "e9");
    assert.equal(read.idle, false);
    core.notify("state", { idle: true });
  });

  test("the model catalog is answered and session actions of an extension reach the core as requests", async () => {
    const catalog = await core.ask("models", {});
    assert.ok(catalog.models.length > 10, "built-in models are listed");
    assert.ok(Array.isArray(catalog.available));
    // The thinking level is clamped to what the current model supports, as in JavaScript: use a model that reasons.
    const reasoning = catalog.models.find((model) => model.reasoning);
    core.notify("state", { model: { provider: reasoning.provider, id: reasoning.id } });
    core.hostRequests.length = 0;
    await core.ask("input", { text: "/fx-act", source: "rpc" });
    core.notify("state", { model: { provider: "fx", id: "fx-model" } });
    const seen = (method) => core.hostRequests.filter((request) => request.m === method).map((request) => request.p);
    assert.equal(seen("send_message").length, 1);
    assert.equal(seen("send_message")[0].message.customType, "fx-msg");
    assert.equal(seen("send_message")[0].deliverAs, "nextTurn");
    assert.equal(seen("send_user_message").length, 1);
    assert.equal(seen("send_user_message")[0].content, "from extension");
    const activations = seen("set_active_tools");
    assert.deepEqual(activations.map(change => change.names), [["read"]]);
    const rebuilt = await core.ask("system_prompt", { tools: ["read"], reason: "test" });
    assert.equal(activations[0].basePrompt, rebuilt.systemPrompt);
    assert.deepEqual(seen("set_thinking_level"), [{ level: "high" }]);
  });

  test("a dialog is a ui request and the answer comes back to the extension", async () => {
    core.handlers.set("ui", (p) => (p.method === "select" ? { type: "extension_ui_response", id: p.id, value: "b" } : {}));
    core.hostRequests.length = 0;
    await core.ask("input", { text: "/fx-ask", source: "rpc" });
    const dialog = core.hostRequests.find((request) => request.m === "ui").p;
    assert.equal(dialog.type, "extension_ui_request");
    assert.equal(dialog.method, "select");
    assert.equal(dialog.title, "Pick one");
    assert.deepEqual(dialog.options, ["a", "b"]);
    assert.equal(core.hostRequests.find((request) => request.m === "append_entry").p.entry.data.value, "b");
  });

  test("a dialog that nobody answers closes on its timeout in the host and the core is told", async () => {
    core.handlers.set("ui", () => new Promise(() => {}));
    core.hostRequests.length = 0;
    await core.ask("input", { text: "/fx-wait", source: "rpc" });
    const dialog = core.hostRequests.find((request) => request.m === "ui").p;
    assert.equal(dialog.method, "confirm");
    assert.equal(dialog.timeout, 60);
    const closed = await core.note("ui_closed", (p) => p.uiId === dialog.id);
    assert.equal(closed.uiId, dialog.id);
    assert.equal(core.hostRequests.find((request) => request.m === "append_entry").p.entry.data.value, false);
  });

  test("a ui_response notice answers a dialog too", async () => {
    core.handlers.set("ui", () => new Promise(() => {}));
    core.hostRequests.length = 0;
    const running = core.start("input", { text: "/fx-ask", source: "rpc" });
    const dialog = await new Promise((resolve) => {
      const timer = setInterval(() => {
        const request = core.hostRequests.find((r) => r.m === "ui");
        if (request) { clearInterval(timer); resolve(request.p); }
      }, 5);
    });
    core.notify("ui_response", { uiId: dialog.id, value: "a" });
    assert.equal((await running.done).ok, true);
    assert.equal(core.hostRequests.find((request) => request.m === "append_entry").p.entry.data.value, "a");
  });

  test("tool_execute streams updates and returns the result; abort ends a running tool", async () => {
    const done = await core.ask("tool_execute", { toolCallId: "t1", name: "fx_echo", args: { text: "hi" } });
    assert.deepEqual(done.content, [{ type: "text", text: "echo:hi" }]);
    assert.deepEqual(done.details, { done: true });
    const updates = core.notes.filter((note) => note.m === "tool_update" && note.p.toolCallId === "t1").map((note) => note.p.partial.content[0].text);
    assert.deepEqual(updates, ["half", "most"]);

    const slow = core.start("tool_execute", { toolCallId: "t2", name: "fx_slow", args: {} });
    await new Promise((resolve) => setTimeout(resolve, 50));
    core.notify("abort", { id: slow.id });
    const stopped = await slow.done;
    assert.equal(stopped.ok, true);
    assert.deepEqual(stopped.v.details, { aborted: true });
  });

  test("tool_execute of an unknown tool is an error result, not a protocol error", async () => {
    const answer = await core.ask("tool_execute", { toolCallId: "t3", name: "nope", args: {} });
    assert.equal(answer.isError, true);
  });

  test("system_prompt is built from the resources and the tool guidelines", async () => {
    const answer = await core.ask("system_prompt", { tools: ["read", "bash", "fx_echo"], reason: "test" });
    assert.equal(typeof answer.systemPrompt, "string");
    assert.ok(answer.systemPrompt.length > 200);
    assert.ok(answer.systemPrompt.includes("fx_echo"), "the extension tool is described");
    assert.deepEqual(answer.options.selectedTools, ["read", "bash", "fx_echo"]);
  });

  test("before_agent_start returns the extension's prompt and message", async () => {
    const answer = await core.ask("before_agent_start", { prompt: "go", systemPrompt: "base prompt" });
    assert.equal(answer.systemPrompt, "changed prompt");
    assert.equal(answer.messages.length, 1);
    assert.equal(answer.messages[0].customType, "fx-note");
  });

  test("requests are handled concurrently: a dialog and a tool do not wait for each other", async () => {
    const slow = core.start("tool_execute", { toolCallId: "t4", name: "fx_slow", args: {} });
    const quick = await core.ask("tool_execute", { toolCallId: "t5", name: "fx_echo", args: { text: "now" } });
    assert.equal(quick.content[0].text, "echo:now");
    core.notify("abort", { id: slow.id });
    await slow.done;
  });

  test("an unknown method is an error answer and an unknown protocol is refused", async () => {
    const unknown = await core.call("no_such_method");
    assert.equal(unknown.ok, false);
    assert.match(unknown.e, /unknown method/);
  });
});

describe("extension host start-up", () => {
  test("a core with an unknown protocol number is refused", async () => {
    const dir = path.join(scratch, "agent-refuse");
    writeAgentDir(dir);
    await withCore(dir, async (core) => {
      const answer = await core.call("hello", HELLO({ protocol: 2 }));
      assert.equal(answer.ok, false);
      assert.match(answer.e, /unsupported protocol 2/);
      const early = await core.call("emit", { event: { type: "agent_start" } });
      assert.equal(early.ok, false);
      assert.match(early.e, /before hello/);
    });
  });

  test("shutdown runs session_shutdown handlers, answers, and the host exits", async () => {
    const dir = path.join(scratch, "agent-shutdown");
    writeAgentDir(dir);
    fs.writeFileSync(path.join(dir, "extensions", "d-bye.js"), `import fs from "node:fs";
export default function (pi) { pi.on("session_shutdown", (event) => fs.writeFileSync(${JSON.stringify(path.join(scratch, "bye.txt"))}, event.reason)); }`);
    await withCore(dir, async (core) => {
      await core.ask("hello", HELLO());
      core.notify("session", SESSION);
      assert.deepEqual(await core.ask("shutdown", { reason: "quit" }), {});
      assert.equal(await core.exited, 0);
    });
    assert.equal(fs.readFileSync(path.join(scratch, "bye.txt"), "utf8"), "quit");
  });

  test("auth hands out the key and says whether the account is a flat-rate plan", async () => {
    const dir = path.join(scratch, "agent-auth");
    writeAgentDir(dir);
    const model = (id) => `{ id: ${JSON.stringify(id)}, name: ${JSON.stringify(id)}, reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8000, maxTokens: 1000 }`;
    fs.writeFileSync(path.join(dir, "extensions", "e-providers.js"), `export default function (pi) {
  pi.registerProvider("plan", {
    baseUrl: "http://127.0.0.1:9/v1", api: "openai-completions", models: [${model("plan-m")}],
    oauth: { name: "Plan", isSubscription: true, login: async () => ({}), refreshToken: async (credential) => credential, getApiKey: (credential) => "key-of-" + credential.access },
  });
  pi.registerProvider("keyed", { baseUrl: "http://127.0.0.1:9/v1", api: "openai-completions", apiKey: "sk-fake-keyed", models: [${model("keyed-m")}] });
}`);
    fs.writeFileSync(path.join(dir, "auth.json"), JSON.stringify({ plan: { type: "oauth", access: "tok-a", refresh: "tok-r", expires: Date.now() + 3_600_000 } }));
    await withCore(dir, async (core) => {
      await core.ask("hello", HELLO());
      const plan = await core.ask("auth", { provider: "plan", modelId: "plan-m" });
      assert.equal(plan.ok, true, plan.error);
      assert.equal(plan.apiKey, "key-of-tok-a");
      assert.equal(plan.subscription, true);
      const keyed = await core.ask("auth", { provider: "keyed", modelId: "keyed-m" });
      assert.equal(keyed.ok, true, keyed.error);
      assert.equal(keyed.apiKey, "sk-fake-keyed");
      assert.equal(keyed.subscription, false);
      const unknown = await core.ask("auth", { provider: "keyed", modelId: "nothing" });
      assert.equal(unknown.ok, false);
      assert.ok(!("subscription" in unknown));
    });
  });

  test("a flag that no extension registered is an error in the hello answer", async () => {
    const dir = path.join(scratch, "agent-unknown-flag");
    writeAgentDir(dir);
    await withCore(dir, async (core) => {
      const hello = await core.ask("hello", HELLO({ flags: { "no-such-flag": true } }));
      assert.ok(hello.errors.some((error) => /Unknown option.*--no-such-flag/.test(error.error)), JSON.stringify(hello.errors));
    });
  });

  test("command-line options: an extra extension path, a system prompt and no skills", async () => {
    const dir = path.join(scratch, "agent-options");
    writeAgentDir(dir);
    const extra = path.join(scratch, "extra-extension.js");
    fs.writeFileSync(extra, `export default function (pi) { pi.registerTool({ name: "fx_extra", label: "Extra", description: "from --extension", parameters: { type: "object", properties: {} }, async execute() { return { content: [] }; } }); }`);
    await withCore(dir, async (core) => {
      const hello = await core.ask("hello", HELLO({ options: { extensions: [extra], systemPrompt: "FIXTURE-BASE-PROMPT", noSkills: true, noContextFiles: true } }));
      assert.ok(hello.tools.some((tool) => tool.name === "fx_extra"));
      core.notify("session", SESSION);
      const prompt = await core.ask("system_prompt", { tools: ["read"], reason: "options" });
      assert.ok(prompt.systemPrompt.includes("FIXTURE-BASE-PROMPT"));
      assert.deepEqual(prompt.options.skills, []);
      assert.deepEqual(prompt.options.contextFiles, []);
    });
  });

  test("a flag from hello reaches the extension", async () => {
    const dir = path.join(scratch, "agent-flags");
    writeAgentDir(dir);
    fs.writeFileSync(path.join(dir, "extensions", "e-flag.js"), `export default function (pi) {
  pi.registerFlag("fx-own", { type: "string", description: "A flag of this extension" });
  pi.registerCommand("fx-getflag", { description: "flag", handler: async () => { pi.appendEntry("fx-flag", { value: pi.getFlag("fx-own") }); } });
}`);
    await withCore(dir, async (core) => {
      await core.ask("hello", HELLO({ flags: { "fx-own": "seen" } }));
      core.notify("session", SESSION);
      await core.ask("input", { text: "/fx-getflag", source: "rpc" });
      assert.equal(core.hostRequests.find((request) => request.m === "append_entry").p.entry.data.value, "seen");
    });
  });
});

describe("extension host with the real extensions", () => {
  test("hello loads every extension of this repository from a scratch copy", { timeout: 180000 }, async () => {
    const dir = path.join(scratch, "agent-real");
    for (const name of ["extensions", "scripts", "skills"]) {
      fs.cpSync(path.join(root, "agent", name), path.join(dir, name), { recursive: true, filter: (source) => !source.includes("node_modules") });
    }
    // The extensions import npm packages; from the scratch copy they resolve through this link, as from the checkout.
    fs.symlinkSync(path.join(root, "node_modules"), path.join(dir, "node_modules"));
    await withCore(dir, smoke);
  });
});

/** The real extensions' hello and a system prompt over them. */
async function smoke(core) {
  const started = Date.now();
  const hello = await core.ask("hello", HELLO({ mode: "print", hasUI: false }));
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  process.stderr.write(`real extensions: ${hello.tools.length} tools, ${hello.commands.length} commands, ${hello.flags.length} flags, ${hello.providers.length} providers, ${hello.errors.length} errors, hello in ${seconds}s\n`);
  for (const error of hello.errors) process.stderr.write(`  load error: ${JSON.stringify(error).slice(0, 300)}\n`);
  assert.ok(hello.tools.length > 20, "the real tools are listed");
  assert.ok(hello.commands.length > 20, "the real commands are listed");
  assert.deepEqual(hello.errors, []);
  core.notify("session", SESSION);
  const prompt = await core.ask("system_prompt", { tools: hello.tools.map((tool) => tool.name).concat(["read", "bash", "edit", "write"]), reason: "smoke" });
  assert.ok(prompt.systemPrompt.length > 1000);
}
