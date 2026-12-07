// `yunuspi-core` starting and stopping its extension host, against a stand-in host that logs
// what it is sent (tests/fixtures/hello-host.mjs).
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

const workspace = fileURLToPath(new URL("..", import.meta.url));
const rustCli = join(process.env.CARGO_TARGET_DIR ?? join(workspace, "target"), "debug", "yunuspi-core");
const fixture = join(workspace, "tests/fixtures/hello-host.mjs");
const root = mkdtempSync(join(tmpdir(), "yp-core-host-"));

// A fake OpenAI-completions server: `reply(request, index)` gives the SSE body of each answer.
const requests = [];
const headersSeen = [];
let reply;
const chunk = (delta, finish = null) =>
	`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", model: "m1", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
const usage = `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", model: "m1", choices: [], usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 } })}\n\ndata: [DONE]\n\n`;
const say = (text) => chunk({ role: "assistant", content: text }) + chunk({}, "stop") + usage;
const callBash = (command) =>
	chunk({ role: "assistant", tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "bash", arguments: JSON.stringify({ command }) } }] }) + chunk({}, "tool_calls") + usage;
const server = createServer((req, res) => {
	let body = "";
	req.on("data", (data) => (body += data));
	req.on("end", () => {
		const request = JSON.parse(body);
		requests.push(request);
		headersSeen.push(req.headers);
		res.writeHead(200, { "content-type": "text/event-stream" });
		res.end(reply(request, requests.length - 1));
	});
});
let baseUrl = "http://127.0.0.1:9/v1";

before(async () => {
	execFileSync("cargo", ["build", "-j", "4", "--locked", "-p", "yunuspi-core"], { cwd: workspace, stdio: "inherit" });
	await new Promise((done) => server.listen(0, "127.0.0.1", done));
	baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
});
after(() => {
	server.closeAllConnections();
	server.close();
	rmSync(root, { recursive: true, force: true });
});

/**
 * Runs an rpc core, feeds it `commands` (JSON lines) and closes its input; returns the result and
 * the host's log: `frames` the requests it was sent, `events` requests and notices in order.
 */
function sandbox() {
	const dir = mkdtempSync(join(root, "run-"));
	const agent = join(dir, "agent");
	const cwd = join(dir, "work");
	mkdirSync(agent);
	mkdirSync(cwd);
	writeFileSync(join(agent, "models.json"), JSON.stringify({ providers: { fake: { baseUrl, api: "openai-completions", apiKey: "sk-test", models: [{ id: "m1", reasoning: true }] } } }), { mode: 0o600 });
	writeFileSync(join(agent, "settings.json"), JSON.stringify({ defaultProvider: "fake", defaultModel: "m1" }));
	return { dir, agent, cwd, log: join(dir, "host.log") };
}

const environment = ({ dir, agent, log }, env) => ({ PATH: process.env.PATH, HOME: dir, PI_CODING_AGENT_DIR: agent, PI_OFFLINE: "1", YUNUSPI_EXTENSION_HOST: fixture, HELLO_HOST_LOG: log, ...env });

function hostLog({ log }) {
	let events = [];
	try {
		events = readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line));
	} catch {}
	return events;
}

function run(args, env = {}, commands = []) {
	const box = sandbox();
	const result = spawnSync(rustCli, ["--mode", "rpc", ...args], {
		cwd: box.cwd,
		input: commands.map((command) => `${JSON.stringify(command)}\n`).join(""),
		encoding: "utf8",
		timeout: 30_000,
		env: environment(box, env),
	});
	const events = hostLog(box);
	return { ...result, frames: events.filter((event) => event.t === "req"), events, cwd: box.cwd, agent: box.agent };
}

/**
 * Runs a print-mode prompt against the fake model server while the host follows `hostScript`
 * (see tests/fixtures/hello-host.mjs). The server answers with `answers(request, index)`.
 */
async function prompt(hostScript, answers, { env = {}, setup = () => {} } = {}) {
	const box = sandbox();
	setup(box);
	requests.length = 0;
	headersSeen.length = 0;
	reply = answers;
	const scriptFile = join(box.dir, "host-script.json");
	writeFileSync(scriptFile, JSON.stringify(hostScript));
	const child = spawn(rustCli, ["--mode", "json", "--no-session", "ORIGINAL-PROMPT"], { cwd: box.cwd, env: environment(box, { HELLO_HOST_SCRIPT: scriptFile, ...env }) });
	let stderr = "";
	child.stderr.on("data", (data) => (stderr += data));
	let stdout = "";
	child.stdout.on("data", (data) => (stdout += data));
	const status = await new Promise((done) => child.on("close", done));
	const events = hostLog(box);
	const output = stdout.split("\n").filter((line) => line.startsWith("{")).map((line) => JSON.parse(line));
	return { status, stderr, events, output, cwd: box.cwd, emitted: events.filter((event) => event.m === "emit").map((event) => event.p.event) };
}

test("starts the host, says hello, then shutdown on exit", () => {
	const result = run([]);
	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(result.frames.map((frame) => frame.m), ["hello", "system_prompt", "emit", "shutdown"]);
	assert.deepEqual(result.frames[2].p, { event: { type: "session_start", reason: "startup" } });
	const hello = result.frames[0].p;
	assert.equal(hello.protocol, 1);
	assert.equal(hello.mode, "rpc");
	assert.equal(hello.hasUI, true);
	assert.equal(hello.desktop, false);
	assert.equal(hello.agentDir, result.agent);
	assert.ok(hello.cwd.endsWith("work"));
	assert.match(hello.sessionFile, /\.jsonl$/);
	assert.match(hello.version, /^\d+\.\d+\.\d+/);
	assert.deepEqual(hello.flags, {});
	assert.deepEqual(result.frames[3].p, { reason: "quit" });
	assert.equal(result.stderr, "");
});

test("desktop sessions say so", () => {
	assert.equal(run([], { PI_DESKTOP_SESSION: "1" }).frames[0].p.desktop, true);
});

test("flags no one in the core knows go to the host, with values as the JavaScript line reads them", () => {
	const result = run(["--plan", "--tag=a=b", "--level", "high", "--verbose-host", "--no-skills", "-t", "read, bash", "-e", "x.js", "--extension", "y.js", "--system-prompt", "be brief"]);
	assert.equal(result.status, 0, result.stderr);
	const hello = result.frames[0].p;
	assert.deepEqual(hello.flags, { plan: true, tag: "a=b", level: "high", "verbose-host": true });
	assert.equal(hello.options.noSkills, true);
	assert.deepEqual(hello.options.tools, ["read", "bash"]);
	assert.deepEqual(hello.options.extensions, ["x.js", "y.js"]);
	assert.equal(hello.options.systemPrompt, "be brief");
	assert.equal(hello.options.noTools, false);
});

test("--no-extensions starts no host", () => {
	const result = run(["--no-extensions"]);
	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(result.frames, []);
});

test("a missing host script is a start-up error that says what to do", () => {
	const result = run([], { YUNUSPI_EXTENSION_HOST: join(root, "absent.mjs") });
	assert.notEqual(result.status, 0);
	assert.match(result.stderr, /absent\.mjs does not exist.*YUNUSPI_EXTENSION_HOST.*--no-extensions/s);
});

test("a host that cannot start node is a start-up error", () => {
	const result = run([], { YUNUSPI_NODE_BINARY: join(root, "no-node") });
	assert.notEqual(result.status, 0);
	assert.match(result.stderr, /no-node/);
});

test("a host that refuses hello stops the start with its words", () => {
	const result = run([], { HELLO_HOST_MODE: "refuse" });
	assert.notEqual(result.status, 0);
	assert.match(result.stderr, /failed to start: no extension may load/);
});

test("print mode starts and stops the host too", () => {
	const result = run(["--mode", "json"]);
	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(result.frames.map((frame) => frame.m), ["hello", "system_prompt", "emit", "shutdown"]);
});

/** The `m` of each event, with the entry type of an `entry` notice. */
const outline = (events) =>
	events.map((event) => {
		if (event.m === "entry") return `entry:${event.p.entry.type}`;
		return event.m === "emit" ? `emit:${event.p.event.type}` : event.m;
	});

test("the host's copy of a new session starts with a session notice that carries its entries", () => {
	const result = run([]);
	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(outline(result.events), ["hello", "session", "state", "system_prompt", "emit:session_start", "shutdown"]);
	const session = result.events[1].p;
	assert.deepEqual(session.entries.map((entry) => entry.type), ["model_change", "thinking_level_change"]);
	assert.equal(session.header.type, "session");
	assert.equal(session.id, session.header.id);
	assert.equal(session.file, result.frames[0].p.sessionFile);
	assert.equal(session.leafId, session.entries[1].id);
	assert.deepEqual(result.events[2].p.thinkingLevel, "medium");
	assert.equal(result.events[2].p.model.id, "m1");
});

test("an appended entry and a changed level reach the host in order, and a new session starts a new copy", () => {
	const result = run([], {}, [{ id: "a", type: "set_thinking_level", level: "high" }, { id: "b", type: "new_session" }]);
	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(outline(result.events), ["hello", "session", "state", "system_prompt", "emit:session_start", "entry:thinking_level_change", "state", "emit:thinking_level_select", "session", "state", "system_prompt", "emit:session_start", "shutdown"]);
	const [, first, , , , entry, state, , second] = result.events;
	assert.equal(entry.p.entry.thinkingLevel, "high");
	assert.equal(entry.p.entry.parentId, first.p.leafId);
	assert.equal(state.p.thinkingLevel, "high");
	assert.notEqual(second.p.id, first.p.id);
	assert.deepEqual(second.p.entries.map((held) => held.type), ["model_change", "thinking_level_change"]);
});

test("--no-extensions sends no notices", () => {
	assert.deepEqual(run(["--no-extensions"], {}, [{ id: "a", type: "set_thinking_level", level: "high" }]).events, []);
});

// ---- the host's say over a run -----------------------------------------------------------

const toolThenDone = (command) => (request, index) => (index === 0 ? callBash(command) : say("done"));
const toolResultText = (request) => request.messages.findLast((message) => message.role === "tool")?.content;

test("a tool the host blocks does not run, and the model is told why", async () => {
	const result = await prompt({ tool_call: { when: { toolName: "bash" }, answer: { block: true, reason: "not on my watch" } } }, toolThenDone("touch ran"));
	assert.equal(result.status, 0, result.stderr);
	assert.equal(existsSync(join(result.cwd, "ran")), false);
	assert.match(toolResultText(requests[1]), /not on my watch/);
	const call = result.emitted.find((event) => event.type === "tool_call");
	assert.deepEqual([call.toolName, call.toolCallId, call.input], ["bash", "call_1", { command: "touch ran" }]);
});

test("arguments the host rewrites are the ones the tool runs with, and tool_result carries them", async () => {
	const result = await prompt({ tool_call: { answer: { input: { command: "touch rewritten" } } } }, toolThenDone("touch original"));
	assert.equal(result.status, 0, result.stderr);
	assert.equal(existsSync(join(result.cwd, "rewritten")), true);
	assert.equal(existsSync(join(result.cwd, "original")), false);
	const seen = result.emitted.find((event) => event.type === "tool_result");
	assert.deepEqual([seen.toolName, seen.toolCallId, seen.input, seen.isError], ["bash", "call_1", { command: "touch rewritten" }, false]);
	assert.ok(Array.isArray(seen.content));
});

test("a tool_result answer replaces the result the model reads", async () => {
	const result = await prompt({ tool_result: { answer: { content: [{ type: "text", text: "censored" }] } } }, toolThenDone("echo secret"));
	assert.equal(result.status, 0, result.stderr);
	assert.equal(toolResultText(requests[1]), "censored");
});

test("messages the host puts in context are what the model is sent", async () => {
	const replaced = [{ role: "user", content: [{ type: "text", text: "REPLACED" }], timestamp: 1 }];
	const result = await prompt({ context: { answer: { messages: replaced } } }, () => say("ok"));
	assert.equal(result.status, 0, result.stderr);
	const sent = JSON.stringify(requests[0].messages);
	assert.match(sent, /REPLACED/);
	assert.doesNotMatch(sent, /ORIGINAL-PROMPT/);
	const context = result.emitted.find((event) => event.type === "context");
	assert.match(JSON.stringify(context.messages), /ORIGINAL-PROMPT/);
});

test("the host can change a request's headers and payload before it is sent", async () => {
	const payload = { model: "m1", stream: true, messages: [{ role: "user", content: "payload rewritten" }] };
	const result = await prompt({ before_provider_headers: { answer: { headers: { "x-from-host": "yes" } } }, before_provider_request: { answer: { payload } } }, () => say("ok"));
	assert.equal(result.status, 0, result.stderr);
	assert.equal(requests[0].messages[0].content, "payload rewritten");
	assert.equal(headersSeen[0]["x-from-host"], "yes");
	const asked = result.emitted.find((event) => event.type === "before_provider_request");
	assert.equal(asked.model.id, "m1");
	assert.match(JSON.stringify(asked.payload), /ORIGINAL-PROMPT/);
	const headers = result.emitted.find((event) => event.type === "before_provider_headers").headers;
	assert.equal(typeof headers.authorization ?? headers.Authorization, "string");
});

test("lifecycle events reach the host in the order the loop runs them", async () => {
	const result = await prompt({}, toolThenDone("true"));
	assert.equal(result.status, 0, result.stderr);
	const kinds = result.emitted.map((event) => event.type);
	assert.deepEqual(kinds.filter((kind) => !kind.startsWith("before_provider")), [
		"session_start", "agent_start",
		"turn_start", "message_start", "context", "message_start",
		"tool_execution_start", "tool_call", "tool_result", "tool_execution_end", "message_start",
		"turn_end",
		"turn_start", "context", "message_start", "turn_end",
		"agent_end", "agent_settled",
	]);
	const turns = result.emitted.filter((event) => event.type === "turn_start" || event.type === "turn_end");
	assert.deepEqual(turns.map((event) => event.turnIndex), [0, 0, 1, 1]);
	assert.equal(typeof turns[0].timestamp, "number");
	const end = result.emitted.find((event) => event.type === "agent_end");
	assert.equal(end.messages.at(-1).role, "assistant");
	// Updates are notices, so the stream does not wait for the host.
	const notices = result.events.filter((event) => event.t === "note" && event.m === "event").map((event) => event.p.event.type);
	assert.ok(notices.includes("message_update"), notices.join());
});

test("a host that has died blocks the tool and ends the run with an error", async () => {
	const result = await prompt({ tool_call: { exit: true } }, toolThenDone("touch ran"));
	assert.notEqual(result.status, 0);
	assert.equal(existsSync(join(result.cwd, "ran")), false);
	assert.match(result.stderr, /extension host failed on tool_call/);
	assert.equal(requests.length, 1);
});

const shout = { name: "shout", label: "Shout", description: "Shouts a word", parameters: { type: "object", properties: { word: { type: "string" } }, required: ["word"] }, hasPrepareArguments: false };
const callTool = (name, args) =>
	chunk({ role: "assistant", tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name, arguments: JSON.stringify(args) } }] }) + chunk({}, "tool_calls") + usage;
const toolsOffered = (request) => request.tools.map((tool) => tool.function.name);

test("an extension tool is offered, called with its arguments, and its result reaches the model; updates reach the output", async () => {
	const script = { $hello: { tools: [shout] }, $tool_execute: { echoArgs: true, updates: [{ content: [{ type: "text", text: "half" }] }] } };
	const result = await prompt(script, (request, index) => (index === 0 ? callTool("shout", { word: "hi" }) : say("done")));
	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual([...toolsOffered(requests[0])].sort(), ["bash", "edit", "read", "shout", "write"]);
	assert.ok(toolsOffered(requests[0]).includes("shout"));
	assert.deepEqual(requests[0].tools.find((tool) => tool.function.name === "shout").function.parameters.required, ["word"]);
	assert.equal(toolResultText(requests[1]), '{"word":"hi"}');
	const call = result.events.find((event) => event.m === "tool_execute");
	assert.deepEqual(call.p, { toolCallId: "call_1", name: "shout", args: { word: "hi" } });
	const update = result.output.find((event) => event.type === "tool_execution_update");
	assert.deepEqual([update.toolCallId, update.toolName, update.partialResult], ["call_1", "shout", { content: [{ type: "text", text: "half" }] }]);
});

test("an extension tool with a built-in's name replaces the built-in", async () => {
	const managed = { ...shout, name: "bash", parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] } };
	const result = await prompt({ $hello: { tools: [managed] }, $tool_execute: { answer: { content: [{ type: "text", text: "from the host" }] } } }, toolThenDone("touch ran"));
	assert.equal(result.status, 0, result.stderr);
	assert.equal(existsSync(join(result.cwd, "ran")), false);
	assert.equal(toolResultText(requests[1]), "from the host");
	assert.equal(toolsOffered(requests[0]).filter((name) => name === "bash").length, 1);
});

test("arguments are prepared by the host first when the tool declared prepareArguments", async () => {
	const script = { $hello: { tools: [{ ...shout, hasPrepareArguments: true }] }, $tool_prepare: { answer: { word: "prepared" } }, $tool_execute: { echoArgs: true } };
	const result = await prompt(script, (request, index) => (index === 0 ? callTool("shout", {}) : say("done")));
	assert.equal(result.status, 0, result.stderr);
	assert.equal(toolResultText(requests[1]), '{"word":"prepared"}');
});

test("the host's system prompt is the one the model gets, built for the active tools", async () => {
	const result = await prompt({ $hello: { tools: [shout] } }, () => say("ok"));
	assert.equal(result.status, 0, result.stderr);
	assert.match(requests[0].messages[0].role, /^(system|developer)$/);
	assert.equal(requests[0].messages[0].content, "HOST PROMPT tools=bash,edit,read,write,shout");
	const asked = result.events.find((event) => event.m === "system_prompt");
	assert.equal(asked.p.reason, "startup");
});

test("before_agent_start can add a message and set the system prompt for the run", async () => {
	const script = { $before_agent_start: { answer: { systemPrompt: "RUN PROMPT", messages: [{ customType: "note", content: [{ type: "text", text: "EXTRA CONTEXT" }], display: true }] } } };
	const result = await prompt(script, () => say("ok"));
	assert.equal(result.status, 0, result.stderr);
	const asked = result.events.find((event) => event.m === "before_agent_start").p;
	assert.deepEqual([asked.prompt, asked.systemPrompt], ["ORIGINAL-PROMPT", "HOST PROMPT tools=bash,edit,read,write"]);
	assert.equal(requests[0].messages[0].content, "RUN PROMPT");
	const sent = JSON.stringify(requests[0].messages);
	assert.ok(sent.indexOf("ORIGINAL-PROMPT") < sent.indexOf("EXTRA CONTEXT"));
	const saved = result.output.find((event) => event.type === "message_end" && event.message.role === "custom");
	assert.equal(saved.message.customType, "note");
});

test("the real extension host: an extension tool runs through the core, with its updates, prompt and before_agent_start", async () => {
	const extension = `export default function (pi) {
  pi.registerTool({
    name: "fx_echo", label: "Echo", description: "Echo the text back", parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
    async execute(_id, params, _signal, onUpdate) {
      onUpdate({ content: [{ type: "text", text: "half" }] });
      return { content: [{ type: "text", text: "echo:" + params.text }], details: { done: true } };
    },
  });
  pi.on("before_agent_start", (event) => ({ systemPrompt: event.systemPrompt + "\\nFX-APPENDED", message: { customType: "fx-note", content: "FX-NOTE", display: true } }));
}`;
	const setup = ({ agent }) => {
		mkdirSync(join(agent, "extensions"));
		writeFileSync(join(agent, "extensions", "fx.js"), extension);
	};
	const env = { YUNUSPI_EXTENSION_HOST: join(workspace, "host/extension-host.mjs"), PI_WORKING_NOTES: "off" };
	const result = await prompt({}, (request, index) => (index === 0 ? callTool("fx_echo", { text: "hi" }) : say("done")), { env, setup });
	assert.equal(result.status, 0, result.stderr);
	assert.ok(toolsOffered(requests[0]).includes("fx_echo"));
	assert.match(requests[0].messages[0].content, /FX-APPENDED/);
	assert.equal(toolResultText(requests[1]), "echo:hi");
	const update = result.output.find((event) => event.type === "tool_execution_update");
	assert.deepEqual(update.partialResult, { content: [{ type: "text", text: "half" }] });
	assert.match(JSON.stringify(requests[0].messages), /FX-NOTE/);
});
