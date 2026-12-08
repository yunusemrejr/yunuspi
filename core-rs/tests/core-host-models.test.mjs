// `yunuspi-core` with an extension host: the host's model catalog, the keys it hands out per request and the
// models it streams for (tests/fixtures/hello-host.mjs stands in for the host, then the real host runs the chain).
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { ModelService } from "../host/models.mjs";

const workspace = fileURLToPath(new URL("..", import.meta.url));
const rustCli = join(process.env.CARGO_TARGET_DIR ?? join(workspace, "target"), "debug", "yunuspi-core");
const fixture = join(workspace, "tests/fixtures/hello-host.mjs");
const realHost = join(workspace, "host/extension-host.mjs");
const root = mkdtempSync(join(tmpdir(), "yp-core-models-"));

// Fake provider servers: `reply(request, headers, url)` gives the SSE body of each answer.
const seen = [];
let reply;
const sse = (events) => events.map(([name, data]) => `${name ? `event: ${name}\n` : ""}data: ${JSON.stringify(data)}\n\n`).join("");
const completion = (text) =>
	sse([
		[null, { id: "c1", object: "chat.completion.chunk", model: "m1", choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] }],
		[null, { id: "c1", object: "chat.completion.chunk", model: "m1", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }],
		[null, { id: "c1", object: "chat.completion.chunk", model: "m1", choices: [], usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 } }],
	]) + "data: [DONE]\n\n";
const anthropic = (text) =>
	sse([
		["message_start", { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "claude-x", content: [], stop_reason: null, usage: { input_tokens: 5, output_tokens: 1 } } }],
		["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
		["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } }],
		["content_block_stop", { type: "content_block_stop", index: 0 }],
		["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 4 } }],
		["message_stop", { type: "message_stop" }],
	]);
const server = createServer((req, res) => {
	let body = "";
	req.on("data", (data) => (body += data));
	req.on("end", () => {
		const request = { url: req.url, headers: req.headers, body: JSON.parse(body) };
		seen.push(request);
		res.writeHead(200, { "content-type": "text/event-stream" });
		res.end(reply(request, seen.length - 1));
	});
});
let origin = "http://127.0.0.1:9";

before(async () => {
	execFileSync("cargo", ["build", "-j", "4", "--locked", "-p", "yunuspi-core"], { cwd: workspace, stdio: "inherit" });
	await new Promise((done) => server.listen(0, "127.0.0.1", done));
	origin = `http://127.0.0.1:${server.address().port}`;
});
after(() => {
	server.closeAllConnections();
	server.close();
	rmSync(root, { recursive: true, force: true });
});

const usage = { input: 5, output: 4, cacheRead: 0, cacheWrite: 0, totalTokens: 9, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
/** The assistant message a host answers a `stream` request with. */
const assistant = (content, stopReason) => ({ role: "assistant", content, api: "anthropic-messages", provider: "anth", model: "claude-x", usage, stopReason, timestamp: 1 });
const hostModel = (fields) => ({
	name: fields.id, reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 16384, ...fields,
});

/**
 * Runs a json-mode prompt. `providers` is the `models.json` of the agent directory; `hostScript` scripts the
 * stand-in host, or `real` runs the real host instead. Returns the output events and the host's log.
 */
async function prompt({ providers, hostScript = {}, real = false, args = [], message = "ORIGINAL-PROMPT", settings = {} }) {
	const dir = mkdtempSync(join(root, "run-"));
	const agent = join(dir, "agent");
	const cwd = join(dir, "work");
	mkdirSync(agent);
	mkdirSync(cwd);
	writeFileSync(join(agent, "models.json"), JSON.stringify({ providers }), { mode: 0o600 });
	writeFileSync(join(agent, "settings.json"), JSON.stringify(settings));
	const log = join(dir, "host.log");
	const scriptFile = join(dir, "script.json");
	writeFileSync(scriptFile, JSON.stringify(hostScript));
	seen.length = 0;
	const env = { PATH: process.env.PATH, HOME: dir, PI_CODING_AGENT_DIR: agent, PI_OFFLINE: "1", PI_WORKING_NOTES: "off", YUNUSPI_EXTENSION_HOST: real ? realHost : fixture, HELLO_HOST_LOG: log, HELLO_HOST_SCRIPT: scriptFile };
	const child = spawn(rustCli, ["--mode", "json", "--no-session", ...args, message], { cwd, env });
	let stdout = "";
	let stderr = "";
	child.stdout.on("data", (data) => (stdout += data));
	child.stderr.on("data", (data) => (stderr += data));
	const status = await new Promise((done) => child.on("close", done));
	let hostLog = [];
	try {
		hostLog = readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line));
	} catch {}
	const output = stdout.split("\n").filter((line) => line.startsWith("{")).map((line) => JSON.parse(line));
	return { status, stderr, output, hostLog, requests: hostLog.filter((entry) => entry.t === "req") };
}

const openai = (extra = {}) => ({ fake: { baseUrl: `${origin}/v1`, api: "openai-completions", apiKey: "sk-test", models: [{ id: "m1" }], ...extra } });
const lastAssistant = (output) => output.findLast((event) => event.type === "message_end" && event.message.role === "assistant").message;

test("a model only the host lists is chosen by --provider and --model, and its key comes from the host per request", async () => {
	reply = () => completion("hello from the host model");
	const catalogModel = hostModel({ id: "ext-m", provider: "ext", api: "openai-completions", baseUrl: `${origin}/v1` });
	const result = await prompt({
		providers: openai(),
		hostScript: {
			$models: { answer: { models: [catalogModel], available: [{ provider: "ext", id: "ext-m" }], errors: [] } },
			$auth: { answer: { ok: true, apiKey: "sk-fake-from-host", headers: { "x-extra": "1" } } },
		},
		args: ["--provider", "ext", "--model", "ext-m"],
	});
	assert.equal(result.status, 0, result.stderr);
	assert.equal(seen.length, 1);
	assert.equal(seen[0].body.model, "ext-m");
	assert.equal(seen[0].headers.authorization, "Bearer sk-fake-from-host");
	assert.equal(seen[0].headers["x-extra"], "1");
	const auth = result.requests.find((entry) => entry.m === "auth");
	assert.deepEqual(auth.p, { provider: "ext", modelId: "ext-m" });
	assert.equal(lastAssistant(result.output).content[0].text, "hello from the host model");
	// The catalog is asked for after hello and before the first prompt.
	assert.deepEqual(result.requests.map((entry) => entry.m).slice(0, 2), ["hello", "models"]);
});

test("a model the host does not list is refused by name", async () => {
	const result = await prompt({ providers: openai(), args: ["--provider", "nobody", "--model", "nothing"] });
	assert.notEqual(result.status, 0);
	assert.match(result.stderr, /Model not found: nobody\/nothing/);
});

test("`--model provider/id:level` picks that model at that level, as subagents are launched", async () => {
	reply = () => completion("ok");
	const providers = openai({ models: [{ id: "m1", reasoning: true, thinkingLevelMap: { max: "max" } }] });
	for (const args of [["--model", "fake/m1:max"], ["--provider", "fake", "--model", "fake/m1:max"]]) {
		const result = await prompt({ providers, args });
		assert.equal(result.status, 0, result.stderr);
		assert.equal(lastAssistant(result.output).model, "m1");
		assert.equal(seen[0].body.reasoning_effort, "max");
	}
	// A saved default provider does not claim a model that names its own.
	const settings = { defaultProvider: "elsewhere", defaultModel: "other" };
	for (const args of [["--model", "fake/m1:max"], ["--model", "m1"]]) {
		const result = await prompt({ providers, args, settings });
		assert.equal(result.status, 0, result.stderr);
		assert.equal(lastAssistant(result.output).model, "m1");
	}
});

test("a refusal from auth ends the turn with an error message that says why", async () => {
	reply = () => completion("never sent");
	const result = await prompt({
		providers: openai(),
		hostScript: { $auth: { answer: { ok: false, error: "No API key for fake. Run /login." } } },
	});
	assert.equal(seen.length, 0);
	const message = lastAssistant(result.output);
	assert.equal(message.stopReason, "error");
	assert.match(message.errorMessage, /No API key for fake\. Run \/login\./);
});

test("a model of a wire format the core does not speak streams through the host: text, a tool call, and the run completes", async () => {
	reply = () => assert.fail("a delegated model must not reach a provider from the core");
	const delegated = hostModel({ id: "claude-x", provider: "anth", api: "anthropic-messages", baseUrl: origin });
	const toolCall = { type: "toolCall", id: "toolu_1", name: "bash", arguments: { command: "echo from-bash" } };
	const first = assistant([{ type: "text", text: "Running it." }, toolCall], "toolUse");
	const events = [
		{ type: "start", partial: assistant([], "stop") },
		{ type: "text_start", contentIndex: 0, partial: assistant([{ type: "text", text: "" }], "stop") },
		{ type: "text_delta", contentIndex: 0, delta: "Running it.", partial: assistant([{ type: "text", text: "Running it." }], "stop") },
		{ type: "text_end", contentIndex: 0, content: "Running it.", partial: assistant([{ type: "text", text: "Running it." }], "stop") },
		{ type: "toolcall_start", contentIndex: 1, partial: first },
		{ type: "toolcall_end", contentIndex: 1, toolCall, partial: first },
		{ type: "done", reason: "toolUse", message: first },
	];
	const last = assistant([{ type: "text", text: "All done." }], "stop");
	const result = await prompt({
		providers: openai(),
		hostScript: {
			$models: { answer: { models: [delegated], available: [{ provider: "anth", id: "claude-x" }], errors: [] } },
			$stream: [{ events, answer: first }, { events: [{ type: "start", partial: assistant([], "stop") }, { type: "done", reason: "stop", message: last }], answer: last }],
		},
		args: ["--provider", "anth", "--model", "claude-x"],
	});
	assert.equal(result.status, 0, result.stderr);
	assert.equal(seen.length, 0);
	const updates = result.output.filter((event) => event.type === "message_update").map((event) => event.assistantMessageEvent);
	assert.deepEqual(updates.map((event) => event.type).slice(0, 5), ["text_start", "text_delta", "text_end", "toolcall_start", "toolcall_end"]);
	assert.equal(updates.find((event) => event.type === "text_delta").delta, "Running it.");
	assert.deepEqual(updates.find((event) => event.type === "toolcall_end").toolCall.arguments, { command: "echo from-bash" });
	const done = result.output.find((event) => event.type === "tool_execution_end");
	assert.match(JSON.stringify(done.result), /from-bash/);
	assert.equal(lastAssistant(result.output).content[0].text, "All done.");
	// The request carries the model, the prompt and the tools; the host, not the core, runs the provider hooks.
	const streams = result.requests.filter((entry) => entry.m === "stream");
	assert.equal(streams.length, 2);
	assert.equal(streams[0].p.model.api, "anthropic-messages");
	assert.ok(streams[0].p.context.tools.some((tool) => tool.name === "bash"));
	assert.equal(streams[0].p.context.messages[0].role, "user");
	assert.equal(streams[0].p.options.retryOwner, "session");
	assert.ok(!result.requests.some((entry) => entry.m === "auth"));
	const hooks = result.requests.filter((entry) => entry.m === "emit" && /^before_provider/.test(entry.p.event.type));
	assert.deepEqual(hooks, []);
});

test("the billing mark follows the host: its subscription flag for native requests, its own stamp for streamed ones", async () => {
	reply = () => completion("hi");
	const native = hostModel({ id: "ext-m", provider: "ext", api: "openai-completions", baseUrl: `${origin}/v1` });
	const billing = async (auth) => {
		const result = await prompt({
			providers: openai(),
			hostScript: { $models: { answer: { models: [native], available: [{ provider: "ext", id: "ext-m" }], errors: [] } }, $auth: { answer: { ok: true, apiKey: "sk-fake-from-host", ...auth } } },
			args: ["--provider", "ext", "--model", "ext-m"],
		});
		assert.equal(result.status, 0, result.stderr);
		return lastAssistant(result.output).usage.cost.billing;
	};
	assert.equal(await billing({ subscription: true }), "subscription");
	assert.equal(await billing({ subscription: false }), "metered");
	assert.equal(await billing({}), "metered");

	// A model the host streams arrives stamped by the host's runtime; the core keeps the stamp.
	const delegated = hostModel({ id: "claude-x", provider: "anth", api: "anthropic-messages", baseUrl: origin });
	const stamped = (mark) => {
		const message = assistant([{ type: "text", text: "ok" }], "stop");
		message.usage = { ...usage, cost: { ...usage.cost, ...(mark && { billing: mark }) } };
		return message;
	};
	const streamed = async (mark) => {
		const answer = stamped(mark);
		const result = await prompt({
			providers: openai(),
			hostScript: { $models: { answer: { models: [delegated], available: [{ provider: "anth", id: "claude-x" }], errors: [] } }, $stream: { events: [], answer } },
			args: ["--provider", "anth", "--model", "claude-x"],
		});
		assert.equal(result.status, 0, result.stderr);
		return lastAssistant(result.output).usage.cost.billing;
	};
	assert.equal(await streamed("subscription"), "subscription");
	assert.equal(await streamed("metered"), "metered");
	assert.equal(await streamed(undefined), "metered");
});

test("a delegated model that fails ends the turn with the host's error message", async () => {
	const delegated = hostModel({ id: "claude-x", provider: "anth", api: "anthropic-messages", baseUrl: origin });
	const failed = { ...assistant([], "error"), errorMessage: "400 invalid model options" };
	const result = await prompt({
		providers: openai(),
		hostScript: {
			$models: { answer: { models: [delegated], available: [{ provider: "anth", id: "claude-x" }], errors: [] } },
			$stream: { events: [{ type: "start", partial: assistant([], "stop") }, { type: "error", reason: "error", error: failed }], answer: failed },
		},
		args: ["--provider", "anth", "--model", "claude-x"],
	});
	const message = lastAssistant(result.output);
	assert.equal(message.stopReason, "error");
	assert.match(message.errorMessage, /400 invalid model options/);
});

test("the real host: an Anthropic-format provider with an API key streams through core/ai, key and all", async () => {
	reply = () => anthropic("hello from claude");
	const result = await prompt({
		providers: { anth: { baseUrl: origin, api: "anthropic-messages", apiKey: "sk-ant-test", models: [{ id: "msg-x" }] } },
		real: true,
		args: ["--provider", "anth", "--model", "msg-x"],
	});
	assert.equal(result.status, 0, result.stderr);
	assert.equal(seen.length, 1);
	assert.match(seen[0].url, /\/v1\/messages/);
	assert.equal(seen[0].headers["x-api-key"], "sk-ant-test");
	assert.equal(seen[0].body.model, "msg-x");
	const updates = result.output.filter((event) => event.type === "message_update").map((event) => event.assistantMessageEvent);
	assert.ok(updates.some((event) => event.type === "text_delta" && event.delta === "hello from claude"));
	const message = lastAssistant(result.output);
	assert.equal(message.content[0].text, "hello from claude");
	assert.equal(message.stopReason, "stop");
});

test("the real host: a route the JavaScript core refuses is refused here too", async () => {
	const result = await prompt({
		providers: { anth: { baseUrl: origin, api: "anthropic-messages", apiKey: "sk-ant-test", models: [{ id: "claude-x" }] } },
		real: true,
		args: ["--provider", "anth", "--model", "claude-x"],
	});
	assert.notEqual(result.status, 0);
	assert.match(result.stderr, /anth\/claude-x is refused: reaches Claude through anth/);
	assert.equal(seen.length, 0);
});

test("the real host: a models.json model of the core's own wire format gets its key from the host", async () => {
	reply = () => completion("hello from the real host");
	const result = await prompt({ providers: openai({ apiKey: "sk-fake-real-host" }), real: true });
	assert.equal(result.status, 0, result.stderr);
	assert.equal(seen[0].headers.authorization, "Bearer sk-fake-real-host");
	assert.equal(lastAssistant(result.output).content[0].text, "hello from the real host");
});

test("aborting a run drops the delegated request: the host is told to abort it by id", async () => {
	const dir = mkdtempSync(join(root, "run-"));
	const agent = join(dir, "agent");
	const cwd = join(dir, "work");
	mkdirSync(agent);
	mkdirSync(cwd);
	const delegated = hostModel({ id: "claude-x", provider: "anth", api: "anthropic-messages", baseUrl: origin });
	writeFileSync(join(agent, "models.json"), JSON.stringify({ providers: openai() }), { mode: 0o600 });
	const log = join(dir, "host.log");
	const script = join(dir, "script.json");
	writeFileSync(script, JSON.stringify({
		$models: { answer: { models: [delegated], available: [{ provider: "anth", id: "claude-x" }], errors: [] } },
		$stream: { events: [{ type: "start", partial: assistant([], "stop") }], hang: true },
	}));
	const env = { PATH: process.env.PATH, HOME: dir, PI_CODING_AGENT_DIR: agent, PI_OFFLINE: "1", PI_WORKING_NOTES: "off", YUNUSPI_EXTENSION_HOST: fixture, HELLO_HOST_LOG: log, HELLO_HOST_SCRIPT: script };
	const child = spawn(rustCli, ["--mode", "rpc", "--no-session", "--provider", "anth", "--model", "claude-x"], { cwd, env });
	let stderr = "";
	child.stderr.on("data", (data) => (stderr += data));
	const entries = () => {
		try {
			return readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line));
		} catch {
			return [];
		}
	};
	const until = async (found) => {
		for (let waited = 0; waited < 20_000; waited += 50) {
			const hit = found(entries());
			if (hit) return hit;
			await new Promise((done) => setTimeout(done, 50));
		}
		assert.fail(`not seen in the host log. stderr: ${stderr}`);
	};
	child.stdin.write(`${JSON.stringify({ id: "p", type: "prompt", message: "go" })}\n`);
	const request = await until((log) => log.find((entry) => entry.t === "req" && entry.m === "stream"));
	child.stdin.write(`${JSON.stringify({ id: "a", type: "abort" })}\n`);
	const abort = await until((log) => log.find((entry) => entry.t === "note" && entry.m === "abort"));
	child.stdin.end();
	await new Promise((done) => child.on("close", done));
	assert.equal(abort.p.id, request.id);
});

test("rpc get_available_models lists the host's catalog and refresh_models asks the host again", () => {
	const dir = mkdtempSync(join(root, "run-"));
	const agent = join(dir, "agent");
	const cwd = join(dir, "work");
	mkdirSync(agent);
	mkdirSync(cwd);
	writeFileSync(join(agent, "models.json"), JSON.stringify({ providers: openai() }), { mode: 0o600 });
	const log = join(dir, "host.log");
	const script = join(dir, "script.json");
	const models = [hostModel({ id: "a", provider: "ext", api: "openai-completions", baseUrl: origin }), hostModel({ id: "b", provider: "ext", api: "google-generative-ai", baseUrl: origin }), hostModel({ id: "c", provider: "ext", api: "openai-completions", baseUrl: origin })];
	writeFileSync(script, JSON.stringify({ $models: { answer: { models, available: [{ provider: "ext", id: "a" }, { provider: "ext", id: "b" }], errors: [] } } }));
	const commands = [{ id: "l", type: "get_available_models" }, { id: "r", type: "refresh_models" }];
	const result = spawnSync(rustCli, ["--mode", "rpc", "--no-session", "--provider", "ext", "--model", "a"], {
		cwd, encoding: "utf8", timeout: 30_000, input: commands.map((command) => `${JSON.stringify(command)}\n`).join(""),
		env: { PATH: process.env.PATH, HOME: dir, PI_CODING_AGENT_DIR: agent, YUNUSPI_EXTENSION_HOST: fixture, HELLO_HOST_LOG: log, HELLO_HOST_SCRIPT: script },
	});
	assert.equal(result.status, 0, result.stderr);
	const answers = Object.fromEntries(result.stdout.split("\n").filter((line) => line.startsWith("{")).map((line) => JSON.parse(line)).filter((line) => line.type === "response").map((line) => [line.id, line]));
	assert.deepEqual(answers.l.data.models.map((model) => model.id), ["a", "b"]);
	assert.equal(answers.r.data.total, 2);
	assert.deepEqual([answers.r.data.errors, answers.r.data.aborted], [[], false]);
	const asked = readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line)).filter((entry) => entry.t === "req" && entry.m === "models");
	// The read at start, the refresh the session makes behind it, and the one asked for, which alone forces.
	assert.deepEqual(asked.map((entry) => entry.p), [{ refresh: false }, { refresh: true }, { refresh: true, force: true }]);
});

/** An rpc session on the stand-in host; `ask` sends a command and gives its response. */
function rpcSession({ script, env = {} }) {
	const dir = mkdtempSync(join(root, "run-"));
	const agent = join(dir, "agent");
	const cwd = join(dir, "work");
	mkdirSync(agent);
	mkdirSync(cwd);
	writeFileSync(join(agent, "models.json"), JSON.stringify({ providers: openai() }), { mode: 0o600 });
	const log = join(dir, "host.log");
	const scriptFile = join(dir, "script.json");
	writeFileSync(scriptFile, JSON.stringify(script));
	const child = spawn(rustCli, ["--mode", "rpc", "--no-session", "--provider", "ext", "--model", "a"], {
		cwd, env: { PATH: process.env.PATH, HOME: dir, PI_CODING_AGENT_DIR: agent, YUNUSPI_EXTENSION_HOST: fixture, HELLO_HOST_LOG: log, HELLO_HOST_SCRIPT: scriptFile, ...env },
	});
	let stderr = "";
	child.stderr.on("data", (data) => (stderr += data));
	// Each complete line of stdout is parsed once; a response is kept by its id until its command asks.
	const responses = new Map();
	createInterface({ input: child.stdout }).on("line", (line) => {
		if (!line.startsWith("{")) return;
		const event = JSON.parse(line);
		if (event.type === "response") responses.set(event.id, event);
	});
	let sent = 0;
	const ask = async (command) => {
		const id = `c${++sent}`;
		child.stdin.write(`${JSON.stringify({ id, ...command })}\n`);
		for (let waited = 0; waited < 20_000; waited += 25) {
			if (responses.has(id)) return responses.get(id);
			await new Promise((done) => setTimeout(done, 25));
		}
		assert.fail(`no response to ${command.type}. stderr: ${stderr}`);
	};
	const modelRequests = () => {
		try {
			return readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line)).filter((entry) => entry.t === "req" && entry.m === "models").map((entry) => entry.p);
		} catch {
			return [];
		}
	};
	const close = async () => {
		child.stdin.end();
		await new Promise((done) => child.on("close", done));
	};
	return { ask, modelRequests, close, stderr: () => stderr };
}

const lists = (models, available) => ({ models, available: available.map((model) => ({ provider: model.provider, id: model.id })), errors: [] });
const ids = (response) => response.data.models.map((model) => model.id);

test("rpc: the stored catalog is refreshed once in the background, and a model the network added shows without refresh_models", async () => {
	const a = hostModel({ id: "a", provider: "ext", api: "openai-completions", baseUrl: origin });
	const b = hostModel({ id: "b", provider: "ext", api: "openai-completions", baseUrl: origin });
	const session = rpcSession({ script: { $models: { answers: [lists([a], [a]), lists([a, b], [a, b])] } } });
	try {
		let listed = ids(await session.ask({ type: "get_available_models" }));
		for (let waited = 0; !listed.includes("b") && waited < 20_000; waited += 50) {
			await new Promise((done) => setTimeout(done, 50));
			listed = ids(await session.ask({ type: "get_available_models" }));
		}
		assert.deepEqual(listed, ["a", "b"], session.stderr());
		await new Promise((done) => setTimeout(done, 300));
		assert.deepEqual(session.modelRequests(), [{ refresh: false }, { refresh: true }]);
	} finally {
		await session.close();
	}
});

test("rpc: PI_OFFLINE keeps the stored catalog and makes no network refresh", async () => {
	const a = hostModel({ id: "a", provider: "ext", api: "openai-completions", baseUrl: origin });
	const b = hostModel({ id: "b", provider: "ext", api: "openai-completions", baseUrl: origin });
	const session = rpcSession({ script: { $models: { answers: [lists([a], [a]), lists([a, b], [a, b])] } }, env: { PI_OFFLINE: "1" } });
	try {
		assert.deepEqual(ids(await session.ask({ type: "get_available_models" })), ["a"]);
		await new Promise((done) => setTimeout(done, 500));
		assert.deepEqual(ids(await session.ask({ type: "get_available_models" })), ["a"]);
		assert.deepEqual(session.modelRequests(), [{ refresh: false }]);
		// "Refresh catalogs" is refused without going to the host; re-reading what it has is not.
		const refused = await session.ask({ type: "refresh_models" });
		assert.equal(refused.success, false);
		assert.match(refused.error, /Offline mode is on/);
		const reread = await session.ask({ type: "refresh_models", cachedOnly: true });
		assert.equal(reread.success, true);
		assert.deepEqual(session.modelRequests(), [{ refresh: false }, { refresh: false, reread: true }]);
	} finally {
		await session.close();
	}
});

test("rpc: refresh_models forces, answers with the providers that failed, and a re-read goes nowhere", async () => {
	const a = hostModel({ id: "a", provider: "ext", api: "openai-completions", baseUrl: origin });
	const failure = { provider: "meta", message: "Meta session expired (status 401)" };
	const session = rpcSession({
		script: { $models: { answers: [lists([a], [a]), lists([a], [a]), { ...lists([a], [a]), errors: ["meta: Meta session expired (status 401)"], failures: [failure], aborted: true }, lists([a], [a])] } },
	});
	try {
		// The session's own refresh behind the start has to be in before the click is told apart from it.
		for (let waited = 0; session.modelRequests().length < 2 && waited < 20_000; waited += 25) await new Promise((done) => setTimeout(done, 25));
		const forced = await session.ask({ type: "refresh_models" });
		assert.equal(forced.success, true, session.stderr());
		assert.deepEqual(forced.data, { total: 1, errors: [failure], aborted: true });
		const reread = await session.ask({ type: "refresh_models", cachedOnly: true });
		assert.deepEqual(reread.data, { total: 1, errors: [], aborted: false });
		assert.deepEqual(session.modelRequests(), [{ refresh: false }, { refresh: true }, { refresh: true, force: true }, { refresh: false, reread: true }]);
		assert.match(session.stderr(), /Models: meta: Meta session expired/);
	} finally {
		await session.close();
	}
});

test("the host's refresh does not force unless asked, and one provider's failure is listed without stopping the others", async () => {
	const model = hostModel({ id: "a", provider: "ext", api: "openai-completions", baseUrl: origin });
	const passes = [];
	const answers = [
		{ aborted: false, errors: new Map([["meta", new Error("Meta session expired (status 401)")]]), superseded: ["ext"] },
		{ aborted: false, errors: new Map(), superseded: [] },
	];
	const modelRuntime = {
		whenRegistrationsRestored: async () => {},
		refresh: async (options) => {
			passes.push(options);
			return answers[passes.length - 1];
		},
		getError: () => undefined,
		getModels: () => [model],
		getAvailableSnapshot: () => [model],
	};
	const service = new ModelService({ modelRuntime, settingsManager: {}, getRunner: () => undefined });
	const answer = await service.models({ refresh: true });
	assert.deepEqual(answer.errors, ["meta: Meta session expired (status 401)"]);
	assert.deepEqual(answer.failures, [{ provider: "meta", message: "Meta session expired (status 401)" }]);
	assert.equal(answer.aborted, false);
	assert.deepEqual(answer.available, [{ provider: "ext", id: "a" }]);
	assert.equal(passes.length, 2);
	assert.equal(passes[0].allowNetwork, true);
	assert.ok(passes.every((options) => options.force === undefined));
	// What another pass replaced is asked again.
	assert.deepEqual(passes[1].providers, ["ext"]);
	// Without `refresh` the host reads what it has; `reread` restores the saved lists and goes nowhere.
	await service.models({});
	assert.equal(passes.length, 2);
	answers.push({ aborted: false, errors: new Map(), superseded: [] });
	await service.models({ refresh: false, reread: true });
	assert.equal(passes.pop().allowNetwork, false);
	// "Refresh catalogs" forces.
	answers.push({ aborted: false, errors: new Map(), superseded: [] });
	await service.models({ refresh: true, force: true });
	assert.equal(passes[2].force, true);
});

const settle = (ms) => new Promise((done) => setTimeout(done, ms));
const waitForModelRequests = async (session, count) => {
	for (let waited = 0; session.modelRequests().length < count && waited < 20_000; waited += 25) await settle(25);
	assert.ok(session.modelRequests().length >= count, session.stderr());
};

test("rpc: a background reply that comes after a forced refresh does not replace it", async () => {
	const a = hostModel({ id: "a", provider: "ext", api: "openai-completions", baseUrl: origin });
	const c = hostModel({ id: "c", provider: "ext", api: "openai-completions", baseUrl: origin });
	// The third request (the forced one) is answered first; the second (the background one) after it, with the older list.
	const session = rpcSession({ script: { $models: { answers: [lists([a], [a]), { late: { after: 3, answer: lists([a], [a]) } }, lists([a, c], [a, c])] } } });
	try {
		await waitForModelRequests(session, 2);
		const forced = await session.ask({ type: "refresh_models" });
		assert.equal(forced.data.total, 2, session.stderr());
		// The older list has been sent by now and must have been dropped.
		await settle(400);
		const chosen = await session.ask({ type: "set_model", provider: "ext", modelId: "c" });
		assert.equal(chosen.success, true, session.stderr());
		assert.deepEqual(ids(await session.ask({ type: "get_available_models" })), ["a", "c"]);
	} finally {
		await session.close();
	}
});

test("rpc: a host that never answers the background refresh does not hold the process open", async () => {
	const a = hostModel({ id: "a", provider: "ext", api: "openai-completions", baseUrl: origin });
	const session = rpcSession({ script: { $models: { answers: [lists([a], [a]), { never: true }] } } });
	await waitForModelRequests(session, 2);
	assert.equal((await session.ask({ type: "get_available_models" })).success, true);
	const started = Date.now();
	await session.close();
	assert.ok(Date.now() - started < 5_000, `ended after ${Date.now() - started} ms`);
});

test("rpc: a background refresh that fails is logged and leaves the catalog as it was", async () => {
	const a = hostModel({ id: "a", provider: "ext", api: "openai-completions", baseUrl: origin });
	const b = hostModel({ id: "b", provider: "ext", api: "openai-completions", baseUrl: origin });
	const failure = { provider: "meta", message: "Meta session expired (status 401)" };
	const failed = [
		// The host lists what it has and names a provider that failed.
		{ ...lists([a, b], [a, b]), errors: ["meta: Meta session expired (status 401)"], failures: [failure] },
		// The answer holds no model array.
		{ errors: ["meta: Meta session expired (status 401)"], available: [] },
	];
	for (const background of failed) {
		const session = rpcSession({ script: { $models: { answers: [lists([a, b], [a, b]), background] } } });
		try {
			await waitForModelRequests(session, 2);
			await settle(300);
			assert.match(session.stderr(), /Models: meta: Meta session expired/);
			assert.equal((await session.ask({ type: "get_state" })).success, true, session.stderr());
			const chosen = await session.ask({ type: "set_model", provider: "ext", modelId: "b" });
			assert.equal(chosen.success, true, `${chosen.error} ${session.stderr()}`);
		} finally {
			await session.close();
		}
	}
});
