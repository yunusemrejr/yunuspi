// `yunuspi-core` against the JavaScript core with extensions off: the same fake model
// server, the same commands, then events and session files compared.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const workspace = fileURLToPath(new URL("..", import.meta.url));
const jsCli = join(workspace, "../core/coding-agent/src/cli.js");
const rustCli = join(process.env.CARGO_TARGET_DIR ?? join(workspace, "target"), "debug", "yunuspi-core");
const KEY = "sk-test-never-shown-4711";
const root = mkdtempSync(join(tmpdir(), "yp-core-"));

// ---- fake OpenAI-completions server ----------------------------------------------------

let script; // (request, index) => reply
const requests = [];
const chunk = (delta, finish = null) =>
	`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", model: "m1", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
const usage = `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", model: "m1", choices: [], usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 } })}\n\ndata: [DONE]\n\n`;
const say = (text) => ({ body: chunk({ role: "assistant", content: text }) + chunk({}, "stop") + usage });
const call = (name, args) => ({
	body:
		chunk({ role: "assistant", tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name, arguments: JSON.stringify(args) } }] }) +
		chunk({}, "tool_calls") +
		usage,
});
// A summary request offers no tools; a turn of the conversation always does.
const forSummary = (request) => !request.tools?.length;
const readThenAnswer = (request) => (request.messages.at(-1).role === "tool" ? say("done") : call("read", { path: "note.txt" }));

const server = createServer((req, res) => {
	let body = "";
	req.on("data", (data) => (body += data));
	req.on("end", async () => {
		const request = JSON.parse(body);
		requests.push(request);
		const reply = await script(request, requests.length - 1);
		if (!reply) return; // left hanging until the client gives up
		if (reply.status) {
			res.writeHead(reply.status, { "content-type": "application/json" });
			res.end(JSON.stringify({ error: { message: reply.message } }));
			return;
		}
		res.writeHead(200, { "content-type": "text/event-stream" });
		res.end(reply.body);
	});
});

before(async () => {
	execFileSync("cargo", ["build", "-j", "4", "--locked", "-p", "yunuspi-core"], { cwd: workspace, stdio: "inherit" });
	await new Promise((done) => server.listen(0, "127.0.0.1", done));
});
after(() => {
	server.closeAllConnections();
	server.close();
	rmSync(root, { recursive: true, force: true });
});

// ---- running either core ---------------------------------------------------------------

function sandbox({ settings = {}, api = "openai-completions" } = {}) {
	const dir = mkdtempSync(join(root, "run-"));
	const agent = join(dir, "agent");
	const cwd = join(dir, "work");
	mkdirSync(agent);
	mkdirSync(cwd);
	writeFileSync(join(cwd, "note.txt"), "the note\n");
	const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
	writeFileSync(join(agent, "models.json"), JSON.stringify({ providers: { fake: { baseUrl, api, apiKey: KEY, models: [{ id: "m1" }, { id: "m2" }] } } }), { mode: 0o600 });
	writeFileSync(join(agent, "settings.json"), JSON.stringify({ defaultProvider: "fake", defaultModel: "m1", ...settings }));
	return { dir, agent, cwd };
}

const children = new Set();
// A failed assertion must not leave a core waiting for its next command.
afterEach(() => {
	for (const child of children) child.kill("SIGKILL");
	children.clear();
});

function start(kind, box, args, extra = {}) {
	const [program, first] = kind === "js" ? [process.execPath, [jsCli]] : [rustCli, []];
	const child = spawn(program, [...first, "--no-extensions", ...args], {
		cwd: box.cwd,
		env: { PATH: process.env.PATH, HOME: box.dir, PI_CODING_AGENT_DIR: box.agent, PI_OFFLINE: "1", ...extra },
	});
	children.add(child);
	const run = { child, records: [], stdout: "", stderr: "" };
	let rest = "";
	const waiting = [];
	child.stdout.on("data", (data) => {
		run.stdout += data;
		rest += data;
		const lines = rest.split("\n");
		rest = lines.pop();
		for (const line of lines) if (line.startsWith("{")) run.records.push(JSON.parse(line));
		for (const check of [...waiting]) check();
	});
	child.stderr.on("data", (data) => (run.stderr += data));
	run.exit = new Promise((done) => child.on("close", done));
	run.send = (command) => child.stdin.write(`${typeof command === "string" ? command : JSON.stringify(command)}\r\n`);
	run.until = (match) =>
		new Promise((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error(`timed out; saw ${run.records.map((r) => r.type)}\n${run.stderr}`)), 20_000);
			const check = () => {
				const found = run.records.find(match);
				if (!found) return;
				clearTimeout(timer);
				waiting.splice(waiting.indexOf(check), 1);
				resolve(found);
			};
			waiting.push(check);
			check();
		});
	run.response = (id) => run.until((r) => r.type === "response" && r.id === id);
	run.ask = (command) => {
		run.send(command);
		return run.response(command.id);
	};
	run.close = async () => {
		child.stdin.end();
		return run.exit;
	};
	return run;
}

async function print(kind, box, args) {
	const run = start(kind, box, args);
	run.child.stdin.end();
	run.code = await run.exit;
	return run;
}

function sessionFile(box) {
	const base = join(box.agent, "sessions");
	const folder = join(base, readdirSync(base)[0]);
	const files = readdirSync(folder).filter((name) => name.endsWith(".jsonl"));
	return { folder: readdirSync(base)[0], files: files.map((name) => join(folder, name)) };
}
const entries = (path) => readFileSync(path, "utf8").trim().split("\n").map((line) => JSON.parse(line));

// Times, ids and temp paths differ between runs; everything else must not.
function normal(value, box) {
	const volatile = new Set(["id", "parentId", "timestamp", "responseId", "sessionId", "firstKeptEntryId"]);
	return JSON.parse(
		JSON.stringify(value, (key, item) => (volatile.has(key) && typeof item !== "object" ? "*" : typeof item === "string" ? item.replaceAll(box.dir, "<dir>").replaceAll(box.dir.replaceAll("\\", "/"), "<dir>") : item)),
	);
}
const types = (run) => run.records.map((r) => (r.type === "response" ? `response:${r.command}` : r.type));

// ---- the scenarios ---------------------------------------------------------------------

test("print mode: tool call then answer, as text", async () => {
	script = readThenAnswer;
	const [js, rust] = [await print("js", sandbox(), ["-p", "read it"]), await print("rust", sandbox(), ["-p", "read it"])];
	assert.equal(rust.code, 0, rust.stderr);
	assert.equal(rust.stdout, js.stdout);
	assert.equal(rust.stdout, "done\n");
});

test("json mode: the same events and the same session file; JavaScript opens it", async () => {
	script = readThenAnswer;
	const boxes = { js: sandbox(), rust: sandbox() };
	const runs = {};
	const sent = {};
	for (const kind of ["js", "rust"]) {
		const from = requests.length;
		runs[kind] = await print(kind, boxes[kind], ["--mode", "json", "-p", "read it"]);
		sent[kind] = requests.slice(from);
		assert.equal(runs[kind].code, 0, runs[kind].stderr);
	}
	assert.deepEqual(types(runs.rust), types(runs.js));
	const finals = (kind) => normal(runs[kind].records.filter((r) => /^(message_end|tool_execution_|print_settled|agent_end)/.test(r.type)), boxes[kind]);
	assert.deepEqual(finals("rust"), finals("js"));

	const wire = (kind) => normal(sent[kind].map(({ messages, tools, model }) => ({ model, tools, messages: messages.slice(1) })), boxes[kind]);
	assert.deepEqual(wire("rust"), wire("js"));
	const system = (kind) => normal(sent[kind][0].messages[0], boxes[kind]);
	const [ours, theirs] = ["rust", "js"].map((kind) => JSON.stringify(system(kind)));
	if (ours !== theirs) {
		let at = 0;
		while (ours[at] === theirs[at]) at++;
		const near = (text) => text.slice(Math.max(0, at - 100), at + 200);
		// The workflow annotates PARITY lines; assert's own diff is cut off before the difference.
		console.log(`PARITY system prompt differs at ${at}: rust=${near(ours)} js=${near(theirs)}`);
	}
	assert.ok(ours === theirs, "system prompts differ (see the PARITY line)");

	const files = { js: sessionFile(boxes.js), rust: sessionFile(boxes.rust) };
	assert.equal(files.rust.folder.replace(/run-\w+/, "run"), files.js.folder.replace(/run-\w+/, "run"));
	assert.deepEqual(normal(entries(files.rust.files[0]), boxes.rust), normal(entries(files.js.files[0]), boxes.js));
	if (process.platform !== "win32") assert.equal(statSync(files.rust.files[0]).mode & 0o777, 0o600); // Windows has no file modes
	for (const text of [runs.rust.stdout, runs.rust.stderr, readFileSync(files.rust.files[0], "utf8")]) assert.ok(!text.includes(KEY));

	const opened = start("js", boxes.rust, ["--mode", "rpc", "--session", files.rust.files[0]]);
	const { data } = await opened.ask({ id: "m", type: "get_messages" });
	assert.deepEqual(data.messages.map((m) => m.role), ["user", "assistant", "toolResult", "assistant"]);
	await opened.close();
});

test("rpc: prompt, state, messages, models, new session, unknown commands", async () => {
	script = readThenAnswer;
	const results = {};
	for (const kind of ["js", "rust"]) {
		const box = sandbox();
		const run = start(kind, box, ["--mode", "rpc"]);
		const replies = [];
		replies.push(await run.ask({ id: "s0", type: "get_state" }));
		await run.ask({ id: "p", type: "prompt", message: "read it" });
		await run.until((r) => r.type === "agent_settled");
		const events = types(run).slice(1);
		replies.push(await run.ask({ id: "s1", type: "get_state" }));
		replies.push(await run.ask({ id: "m", type: "get_messages" }));
		replies.push(await run.ask({ id: "bad", type: "set_model", provider: "fake", modelId: "nope" }));
		replies.push(await run.ask({ id: "set", type: "set_model", provider: "fake", modelId: "m2" }));
		replies.push(await run.ask({ id: "new", type: "new_session" }));
		replies.push(await run.ask({ id: "s2", type: "get_state" }));
		const unknown = await run.ask({ id: "x", type: "nope" });
		run.send("not json");
		const parse = await run.until((r) => r.command === "parse");
		assert.equal(await run.close(), 0, run.stderr);
		const kept = replies.map((reply) => {
			const copy = structuredClone(reply);
			delete copy.data?.sessionFile;
			return copy;
		});
		results[kind] = { events, replies: normal(kept, box), unknown, parse };
	}
	assert.deepEqual(results.rust.events, results.js.events);
	assert.deepEqual(results.rust.replies, results.js.replies);
	assert.equal(results.rust.unknown.success, false);
	assert.ok(results.rust.unknown.error.startsWith(results.js.unknown.error));
	assert.equal(results.rust.parse.success, false);
});

test("steer reaches the next request, follow_up runs after, the prompt is saved at once", async () => {
	const box = sandbox();
	const run = start("rust", box, ["--mode", "rpc"]);
	let release;
	const held = new Promise((done) => (release = done));
	const from = requests.length;
	let savedFirst;
	script = async (request) => {
		const index = requests.length - 1 - from;
		if (index === 0) {
			savedFirst = entries(sessionFile(box).files[0]).some((e) => e.message?.role === "user");
			await held;
			return call("read", { path: "note.txt" });
		}
		return say(`answer ${index}`);
	};
	await run.ask({ id: "p", type: "prompt", message: "start" });
	const refused = await run.ask({ id: "p2", type: "prompt", message: "again" });
	assert.match(refused.error, /streamingBehavior/);
	await run.ask({ id: "st", type: "steer", message: "steered" });
	await run.ask({ id: "fu", type: "follow_up", message: "later" });
	assert.equal((await run.ask({ id: "s", type: "get_state" })).data.pendingMessageCount, 2);
	release();
	await run.until((r) => r.type === "agent_settled");
	const sent = requests.slice(from).map((r) => JSON.stringify(r.messages.slice(1)));
	assert.equal(savedFirst, true);
	assert.equal(sent.length, 3, JSON.stringify(requests.slice(from).map((r) => r.messages.slice(1))));
	assert.ok(sent[1].includes("steered") && !sent[1].includes("later"), sent[1].slice(-600));
	assert.ok(sent[2].includes("later"), sent[2].slice(-600));
	await run.close();
});

test("abort stops a hanging request", async () => {
	script = () => undefined;
	const run = start("rust", sandbox(), ["--mode", "rpc"]);
	const from = requests.length;
	await run.ask({ id: "p", type: "prompt", message: "hang" });
	while (requests.length === from) await new Promise((done) => setTimeout(done, 20));
	assert.equal((await run.ask({ id: "a", type: "abort" })).success, true);
	await run.until((r) => r.type === "agent_settled");
	assert.equal((await run.ask({ id: "s", type: "get_state" })).data.isStreaming, false);
	await run.close();
});

test("a transient failure is retried like the JavaScript core does", async () => {
	const settings = { retry: { baseDelayMs: 5 } };
	const seen = {};
	for (const kind of ["js", "rust"]) {
		const from = requests.length;
		script = () => (requests.length - 1 === from ? { status: 500, message: "internal server error" } : say("recovered"));
		const run = start(kind, sandbox({ settings }), ["--mode", "rpc"]);
		await run.ask({ id: "p", type: "prompt", message: "go" });
		await run.until((r) => r.type === "agent_settled");
		await run.close();
		seen[kind] = { events: types(run), requests: requests.length - from };
	}
	assert.deepEqual(seen.rust, seen.js);
	assert.equal(seen.rust.requests, 2);
	assert.ok(seen.rust.events.includes("auto_retry_start"));
});

test("compact writes a summary the next request and JavaScript both use", async () => {
	const box = sandbox({ settings: { compaction: { keepRecentTokens: 1 } } });
	const run = start("rust", box, ["--mode", "rpc"]);
	script = (request) => say(forSummary(request) ? "SUMMARY OF IT" : "fine");
	for (const id of ["one", "two"]) {
		run.records.length = 0;
		await run.ask({ id, type: "prompt", message: `question ${id}` });
		await run.until((r) => r.type === "agent_settled");
	}
	const compacted = await run.ask({ id: "c", type: "compact" });
	assert.equal(compacted.success, true, compacted.error);
	assert.match(compacted.data.summary, /SUMMARY OF IT/);
	assert.ok(forSummary(requests.at(-1)) && !("prompt_cache_key" in requests.at(-1)));
	await run.ask({ id: "three", type: "prompt", message: "question three" });
	await run.until((r) => r.type === "agent_end" && JSON.stringify(r).includes("question three"));
	const after = JSON.stringify(requests.at(-1).messages.slice(1));
	assert.match(after, /SUMMARY OF IT/);
	assert.doesNotMatch(after, /question one/);
	await run.close();
	const [file] = sessionFile(box).files;
	assert.ok(entries(file).some((e) => e.type === "compaction"));
	const opened = start("js", box, ["--mode", "rpc", "--session", file]);
	const { data } = await opened.ask({ id: "m", type: "get_messages" });
	assert.equal(data.messages[0].role, "compactionSummary");
	await opened.close();
});

test("a context overflow is compacted and answered, like the JavaScript core does", async () => {
	const settings = { compaction: { keepRecentTokens: 1 }, retry: { baseDelayMs: 5 } };
	const seen = {};
	for (const kind of ["js", "rust"]) {
		let overflowed = false;
		script = (request) => {
			if (forSummary(request)) return say("SUMMARY OF IT");
			if (overflowed || !JSON.stringify(request.messages.slice(1)).includes("second")) return say("fine");
			overflowed = true;
			return { status: 400, message: "This model's maximum context length is 128000 tokens. (context_length_exceeded)" };
		};
		const run = start(kind, sandbox({ settings }), ["--mode", "rpc"]);
		await run.ask({ id: "one", type: "prompt", message: "first" });
		await run.until((r) => r.type === "agent_settled");
		run.records.length = 0;
		// The JavaScript core only compacts a context it estimates as nearly full.
		await run.ask({ id: "two", type: "prompt", message: `second ${"x".repeat(450_000)}` });
		await run.until((r) => r.type === "agent_settled");
		const { data } = await run.ask({ id: "m", type: "get_messages" });
		await run.close();
		seen[kind] = { // `entry_appended` is JavaScript's accounting receipt for a summary request,
			// which the Rust core does not write yet.
			events: types(run).filter((type) => type !== "message_update" && type !== "entry_appended"), roles: data.messages.map((m) => `${m.role}:${m.stopReason ?? ""}`) };
	}
	assert.deepEqual(seen.rust, seen.js);
	assert.ok(seen.rust.events.includes("compaction_end"), seen.rust.events.join());
});

test("an unsupported model API fails with a clear message", async () => {
	const rust = await print("rust", sandbox({ api: "anthropic-messages" }), ["-p", "hi"]);
	assert.notEqual(rust.code, 0);
	assert.match(rust.stderr, /anthropic-messages.*does not support/s);
});

test("the desktop app's start-up flags, events and questions match the JavaScript core", async () => {
	const inputId = "11111111-2222-4333-8444-555555555555";
	const seen = {};
	for (const kind of ["js", "rust"]) {
		script = readThenAnswer;
		const box = sandbox();
		const models = JSON.parse(readFileSync(join(box.agent, "models.json"), "utf8"));
		models.providers.fake.models.push({ id: "thinker", reasoning: true });
		writeFileSync(join(box.agent, "models.json"), JSON.stringify(models));
		const sessions = join(box.dir, "transcripts");
		const flags = ["--mode", "rpc", "--session-id", "desk-1", "--session-dir", sessions, "--no-approve", "--provider", "fake", "--model", "m1", "--thinking", "high"];
		let run = start(kind, box, flags, { PI_DESKTOP_SESSION: "1" });
		const answers = {};
		const ask = async (id, command) => (answers[id] = await run.ask({ id, ...command }));
		await ask("prompt", { type: "prompt", message: "read it", images: [], streamingBehavior: "steer", desktopInputId: inputId });
		await run.until((r) => r.type === "agent_settled");
		const events = run.records.filter((r) => !["response", "message_update"].includes(r.type));
		// The JavaScript core shares one usage object, so what its `message_start` shows
		// depends on when it is written; the final numbers are in `message_end`.
		for (const event of events) if (event.type === "message_start" && event.message.role === "assistant") delete event.message.usage;
		await ask("history", { type: "get_messages", projection: "desktop", limit: 80 });
		await ask("page", { type: "get_messages", projection: "desktop", limit: 2 });
		await ask("older", { type: "get_messages", projection: "desktop", limit: 2, before: answers.page.data.before, anchor: answers.page.data.anchor });
		await ask("stats", { type: "get_session_stats" });
		await ask("commands", { type: "get_commands" });
		await ask("models", { type: "get_available_models" });
		await ask("refresh", { type: "refresh_models", cachedOnly: true });
		await ask("online", { type: "refresh_models" });
		await ask("levels1", { type: "get_available_thinking_levels" });
		await ask("switch", { type: "set_model", provider: "fake", modelId: "thinker" });
		await ask("levels2", { type: "get_available_thinking_levels" });
		await ask("think", { type: "set_thinking_level", level: "xhigh" });
		await ask("state", { type: "get_state" });
		await ask("queue", { type: "steer", message: "waiting" });
		await ask("cleared", { type: "clear_queue" });
		await ask("closing", { type: "clear_queue", abortPendingInput: true, recoveryId: inputId });
		const changed = run.records.filter((r) => r.type === "thinking_level_changed");
		await run.close();
		const files = readdirSync(sessions).filter((name) => name.endsWith("_desk-1.jsonl"));
		// The same flags open the same file again.
		run = start(kind, box, flags, { PI_DESKTOP_SESSION: "1" });
		await ask("reopened", { type: "get_messages", projection: "desktop", limit: 80 });
		await run.close();
		const temporary = start(kind, box, ["--mode", "rpc", "--no-session", "--no-approve"], { PI_DESKTOP_SESSION: "1" });
		const listed = (await temporary.ask({ id: "t", type: "get_available_models" })).data.models.map((m) => m.id);
		await temporary.close();

		const data = (id) => structuredClone(answers[id].data);
		// JavaScript compiles in one terminal-only command of its own (llama.cpp).
		answers.commands.data.commands = answers.commands.data.commands.filter((c) => c.sourceInfo?.source !== "inline");
		for (const id of ["history", "page", "older", "reopened"]) delete answers[id].data.anchor;
		const stats = data("stats");
		delete stats.sessionFile;
		// The JavaScript accounting adds a label and a breakdown the Rust core does not make yet.
		for (const key of ["costLabel", "costParts", "costRoutes"]) delete stats[key];
		seen[kind] = normal(
			{
				events,
				replies: ["prompt", "history", "page", "older", "commands", "refresh", "online", "levels1", "levels2", "cleared", "closing", "reopened"].map((id) => [id, answers[id].success, answers[id].data ?? answers[id].error]),
				models: data("models").models,
				stats,
				level: answers.state.data.thinkingLevel,
				changed,
				files: files.length,
				listed,
			},
			box,
		);
	}
	for (const key of Object.keys(seen.js)) {
		if (Array.isArray(seen.js[key]))
			seen.js[key].forEach((item, at) => assert.deepEqual(seen.rust[key][at], item, `${key} ${at}: ${JSON.stringify(item).slice(0, 700)}\nRUST ${JSON.stringify(seen.rust[key][at]).slice(0, 700)}`));
		assert.deepEqual(seen.rust[key], seen.js[key], key);
	}
});

test("both cores tell the desktop app how a turn ended", async () => {
	for (const kind of ["js", "rust"]) {
		const box = sandbox({ settings: { retry: { enabled: false } } });
		const run = start(kind, box, ["--mode", "rpc", "--no-session", "--no-approve"], { PI_DESKTOP_SESSION: "1" });
		const end = async (id, reply, during) => {
			script = () => reply;
			const from = run.records.length, sent = requests.length;
			run.send({ id, type: "prompt", message: id });
			await during?.(sent);
			await run.until((r) => r.type === "agent_settled" && run.records.indexOf(r) >= from);
			return run.records.slice(from).find((r) => r.type === "agent_end");
		};
		assert.deepEqual(await end("finished", say("done")), { type: "agent_end" }, kind);
		const failed = await end("failed", { status: 400, message: "unsupported parameter" });
		assert.deepEqual(Object.keys(failed), ["type", "messages"], kind);
		assert.deepEqual(Object.keys(failed.messages[0]).sort(), ["errorMessage", "role", "stopReason"], kind);
		assert.match(failed.messages[0].errorMessage, /unsupported parameter/, kind);
		const stopped = await end("stopped", undefined, async (sent) => {
			while (requests.length === sent) await new Promise((done) => setTimeout(done, 20));
			await run.ask({ id: "stop", type: "abort" });
		});
		assert.deepEqual(stopped, { type: "agent_end", aborted: true }, kind);
		await run.close();
	}
});

test("closing a desktop session saves its queued messages in the files the JavaScript core writes, and a saved message is delivered once", async () => {
	const { getRecoveredInput, listRecoveredInput } = await import(pathToFileURL(join(workspace, "../desktop/recovered-input.mjs")));
	const png = { type: "image", mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0dUAAAAASUVORK5CYII=" };
	const closeId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
	const emptyId = "11111111-2222-4333-8444-555555555555";
	const seen = {};
	for (const kind of ["js", "rust"]) {
		const box = sandbox();
		const sessions = join(box.dir, "transcripts");
		const flags = ["--mode", "rpc", "--session-id", "desk-2", "--session-dir", sessions, "--no-approve", "--provider", "fake", "--model", "m1"];
		const env = { PI_DESKTOP_SESSION: "1" };
		const from = requests.length;
		// The first request is never answered, so its turn stays open while messages queue.
		script = (request, index) => (index === from ? undefined : say("resent"));
		let run = start(kind, box, flags, env);
		const answers = {};
		const ask = async (id, command) => (answers[id] = await run.ask({ id, ...command }));
		await ask("hold", { type: "prompt", message: "hold this turn" });
		for (let wait = 0; requests.length === from; wait++) {
			assert.ok(wait < 200, "the held turn never reached the model");
			await new Promise((done) => setTimeout(done, 50));
		}
		await ask("later", { type: "prompt", message: "after it", streamingBehavior: "followUp" });
		await ask("image", { type: "prompt", message: "", images: [png], streamingBehavior: "steer" });
		await ask("plain", { type: "steer", message: "sent without the app's numbering" });
		await ask("notDesktop", { type: "clear_queue", recoveryId: closeId });
		await ask("badId", { type: "clear_queue", abortPendingInput: true, recoveryId: "not-an-id" });
		await ask("closing", { type: "clear_queue", abortPendingInput: true, recoveryId: closeId });
		await ask("closingAgain", { type: "clear_queue", abortPendingInput: true, recoveryId: closeId });
		await ask("nothing", { type: "clear_queue", abortPendingInput: true, recoveryId: emptyId });
		await ask("state", { type: "get_state" });
		await run.close();

		const root = join(sessions, ".queue-recovery");
		const batch = join(root, closeId);
		const manifest = JSON.parse(readFileSync(join(batch, "manifest.json"), "utf8"));
		const ids = manifest.entries.map((entry) => entry.id);
		const anonymous = (text) => ids.reduce((result, id, at) => result.replaceAll(id, `<message ${at}>`), text);
		const modes = [root, batch, join(batch, "manifest.json"), ...ids.map((id) => join(batch, `${id}.json`))].map((path) => statSync(path).mode & 0o777);
		const saved = {
			files: readdirSync(batch).map(anonymous).sort(),
			manifest: JSON.parse(anonymous(JSON.stringify(manifest))),
			messages: ids.map((id) => JSON.parse(anonymous(readFileSync(join(batch, `${id}.json`), "utf8")))),
			modes,
			nothingSaved: !existsSync(join(root, emptyId)),
		};

		// The app lists and reads what was saved, then sends one message again.
		const listed = await listRecoveredInput(sessions, "desk-2");
		assert.deepEqual(listed.map((entry) => entry.id).sort(), [...ids].sort(), `${kind}: the app finds every saved message`);
		const steered = await getRecoveredInput(sessions, "desk-2", closeId, ids[0]);
		assert.deepEqual(steered.images, [png]);
		const again = ids[1];
		const item = await getRecoveredInput(sessions, "desk-2", closeId, again);
		run = start(kind, box, flags, env);
		const sent = requests.length;
		const resend = { type: "prompt", message: item.text, images: item.images, streamingBehavior: item.kind, recoveryMessageId: again };
		await ask("resend", resend);
		await run.until((r) => r.type === "desktop_input_delivered");
		await run.until((r) => r.type === "agent_settled");
		await ask("resendAgain", resend);
		await ask("badResend", { ...resend, recoveryMessageId: "nope" });
		await run.close();
		const transcript = entries(join(sessions, readdirSync(sessions).find((name) => name.endsWith("_desk-2.jsonl"))));
		const left = await listRecoveredInput(sessions, "desk-2");

		seen[kind] = JSON.parse(
			anonymous(
				JSON.stringify({
					replies: ["hold", "later", "image", "plain", "notDesktop", "badId", "closing", "closingAgain", "nothing", "resend", "resendAgain", "badResend"].map((id) => [id, answers[id].success, answers[id].data ?? answers[id].error]),
					pending: answers.state.data.pendingMessageCount,
					saved,
					resent: {
						requests: requests.length - sent,
						events: run.records.filter((r) => r.type === "desktop_input_delivered" || (r.type === "message_start" && r.message.role === "user")).map((r) => [r.type, r.desktopInputId, r.recoveryMessageId]),
						receipt: existsSync(join(root, ".delivered", again)),
						transcript: transcript.filter((e) => e.message?.desktopInputId).map((e) => [e.message.role, e.message.desktopInputId]),
						left: left.map((entry) => entry.id),
					},
				}),
			),
		);
		assert.equal(seen[kind].saved.manifest.entries.length, 2, `${kind}: both numbered messages were saved and the plain steer was not`);
	}
	assert.deepEqual(seen.rust, seen.js);
	assert.deepEqual(
		seen.js.saved.manifest.entries.map((entry) => [entry.kind, entry.preview, entry.imageCount]),
		[["steer", "", 1], ["followUp", "after it", 0]],
	);
});

test("a queued desktop message is saved the moment it is queued, settled when it is delivered, and kept by its id when queued again", async () => {
	const { getRecoveredInput, listRecoveredInput } = await import(pathToFileURL(join(workspace, "../desktop/recovered-input.mjs")));
	const png = { type: "image", mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0dUAAAAASUVORK5CYII=" };
	const closeId = "cccccccc-bbbb-4ccc-8ddd-eeeeeeeeeeee";
	const isId = (name) => /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(name);
	const pause = (ms) => new Promise((done) => setTimeout(done, ms));
	const seen = {};
	for (const kind of ["js", "rust"]) {
		const flags = (box, session) => ["--mode", "rpc", "--session-id", session, "--session-dir", join(box.dir, "transcripts"), "--no-approve", "--provider", "fake", "--model", "m1"];
		const env = { PI_DESKTOP_SESSION: "1" };
		// A turn that stays open while messages queue; its request is never answered.
		const hold = async (run) => {
			const from = requests.length;
			script = (request, index) => (index === from ? undefined : say("resent"));
			await run.ask({ id: `hold${from}`, type: "prompt", message: "hold this turn" });
			for (let wait = 0; requests.length === from; wait++) {
				assert.ok(wait < 200, "the held turn never reached the model");
				await pause(50);
			}
		};

		// 1. Two messages queue, the core is killed: both are already saved, as one batch each.
		const box = sandbox();
		const sessions = join(box.dir, "transcripts");
		const root = join(sessions, ".queue-recovery");
		let run = start(kind, box, flags(box, "desk-3"), env);
		await hold(run);
		await run.ask({ id: "later", type: "prompt", message: "after it", streamingBehavior: "followUp" });
		await run.ask({ id: "image", type: "prompt", message: "", images: [png], streamingBehavior: "steer" });
		await run.ask({ id: "plain", type: "steer", message: "sent without the app's numbering" });
		run.child.kill("SIGKILL");
		await run.exit;
		const batches = readdirSync(root)
			.filter(isId)
			.map((id) => ({ id, manifest: JSON.parse(readFileSync(join(root, id, "manifest.json"), "utf8")) }))
			.sort((a, b) => a.manifest.entries[0].kind.localeCompare(b.manifest.entries[0].kind));
		const ids = batches.map((batch) => batch.id);
		const anonymous = (text) => [...ids.map((id, at) => [id, `<message ${at}>`]), [closeId, "<close>"]].reduce((result, [id, name]) => result.replaceAll(id, name), text);
		assert.equal(batches.length, 2, `${kind}: the plain steer is not saved, the two numbered messages are`);
		const killed = {
			root: readdirSync(root).map(anonymous).sort(),
			batches: batches.map((batch) => ({
				files: readdirSync(join(root, batch.id)).map(anonymous).sort(),
				manifest: JSON.parse(anonymous(JSON.stringify(batch.manifest))),
				message: JSON.parse(anonymous(readFileSync(join(root, batch.id, `${batch.manifest.entries[0].id}.json`), "utf8"))),
				modes: [join(root, batch.id), join(root, batch.id, "manifest.json"), join(root, batch.id, `${batch.id}.json`)].map((path) => statSync(path).mode & 0o777),
			})),
			modes: statSync(root).mode & 0o777,
		};
		for (const batch of batches) assert.equal(batch.manifest.id, batch.manifest.entries[0].id, `${kind}: a message is saved as a batch of its own id`);

		// 2. The app finds both after the crash.
		const listed = await listRecoveredInput(sessions, "desk-3");
		assert.deepEqual(listed.map((entry) => entry.id).sort(), [...ids].sort(), `${kind}: the app finds what the killed core had queued`);
		const [followUp, steer] = ids;
		assert.deepEqual((await getRecoveredInput(sessions, "desk-3", steer, steer)).images, [png]);
		const item = await getRecoveredInput(sessions, "desk-3", followUp, followUp);

		// 3. A restarted core takes one of them again; it keeps its id, so the close does not list it twice.
		run = start(kind, box, flags(box, "desk-3"), env);
		await hold(run);
		const resent = await run.ask({ id: "resend", type: "prompt", message: item.text, images: item.images, streamingBehavior: item.kind, recoveryMessageId: followUp });
		const closed = await run.ask({ id: "close", type: "clear_queue", abortPendingInput: true, recoveryId: closeId });
		await run.close();
		const closeManifest = JSON.parse(readFileSync(join(root, closeId, "manifest.json"), "utf8"));
		assert.deepEqual(closeManifest.entries.map((entry) => entry.id), [followUp], `${kind}: the message queued again keeps its id`);
		const relisted = await listRecoveredInput(sessions, "desk-3");
		assert.deepEqual(relisted.map((entry) => entry.id).sort(), [...ids].sort(), `${kind}: no saved message is listed twice`);
		const again = {
			resend: [resent.success, anonymous(JSON.stringify(resent.data ?? resent.error))],
			closed: anonymous(JSON.stringify(closed.data ?? closed.error)),
			closeManifest: JSON.parse(anonymous(JSON.stringify(closeManifest))),
			root: readdirSync(root).map(anonymous).sort(),
			listed: relisted.map((entry) => [anonymous(entry.id), entry.kind]).sort(),
		};

		// 4. A queued message that is delivered leaves nothing to recover, and the app is told.
		const quiet = sandbox();
		const quietSessions = join(quiet.dir, "transcripts");
		const quietRoot = join(quietSessions, ".queue-recovery");
		run = start(kind, quiet, flags(quiet, "desk-4"), env);
		const first = requests.length;
		let release;
		const gate = new Promise((done) => (release = done));
		script = async (request, index) => (index === first ? (await gate, say("first")) : say("second"));
		await run.ask({ id: "hold", type: "prompt", message: "hold this turn" });
		for (let wait = 0; requests.length === first; wait++) {
			assert.ok(wait < 200, "the held turn never reached the model");
			await pause(50);
		}
		await run.ask({ id: "queued", type: "prompt", message: "after it", streamingBehavior: "followUp" });
		const [queuedId] = readdirSync(quietRoot).filter(isId);
		const queuedBatch = existsSync(join(quietRoot, queuedId, "manifest.json"));
		release();
		await run.until((r) => r.type === "desktop_input_delivered");
		await run.until((r) => r.type === "agent_settled");
		await run.close();
		const name = (text) => text.replaceAll(queuedId, "<queued>");
		const transcript = entries(join(quietSessions, readdirSync(quietSessions).find((file) => file.endsWith("_desk-4.jsonl"))));
		const delivered = {
			queuedBatch,
			left: readdirSync(quietRoot).map(name).sort(),
			events: run.records.filter((r) => r.type === "desktop_input_delivered").map((r) => name(r.recoveryMessageId)),
			transcript: transcript.filter((e) => e.message?.desktopInputId).map((e) => [e.message.role, name(e.message.desktopInputId)]),
			listed: (await listRecoveredInput(quietSessions, "desk-4")).length,
		};
		assert.deepEqual(delivered.events, ["<queued>"], `${kind}: the app is told the queued message was delivered`);
		assert.equal(delivered.queuedBatch, true);
		assert.equal(delivered.listed, 0, `${kind}: a delivered message is not offered again`);

		seen[kind] = { killed, again, delivered };
	}
	assert.deepEqual(seen.rust, seen.js);
});

test("a good reply restarts the retry budget", async () => {
	const settings = { retry: { baseDelayMs: 5, maxRetries: 1 } };
	const failure = { status: 500, message: "internal server error" };
	const seen = {};
	for (const kind of ["js", "rust"]) {
		const from = requests.length;
		script = () => [failure, call("read", { path: "note.txt" }), failure, say("recovered")][requests.length - 1 - from];
		const run = start(kind, sandbox({ settings }), ["--mode", "rpc"]);
		await run.ask({ id: "p", type: "prompt", message: "go" });
		await run.until((r) => r.type === "agent_settled");
		await run.close();
		seen[kind] = {
			events: types(run).filter((type) => type !== "message_update"),
			retries: run.records.filter((r) => r.type.startsWith("auto_retry")).map((r) => [r.type, r.attempt, r.success]),
			requests: requests.length - from,
		};
	}
	assert.deepEqual(seen.rust, seen.js);
	assert.equal(seen.rust.requests, 4);
});

test("SYSTEM.md, APPEND_SYSTEM.md and piped input reach the model as in the JavaScript core", async () => {
	const cases = [
		{ files: { "agent/APPEND_SYSTEM.md": "appended line" }, flags: [] },
		{ files: { "agent/SYSTEM.md": "my own prompt", "work/.pi/APPEND_SYSTEM.md": "project line" }, flags: ["--approve"] },
		{ files: { "work/.pi/SYSTEM.md": "untrusted project prompt" }, flags: ["--no-approve"] },
	];
	for (const { files, flags } of cases) {
		const sent = {};
		for (const kind of ["js", "rust"]) {
			script = () => say("ok");
			const box = sandbox();
			mkdirSync(join(box.cwd, ".pi"));
			for (const [name, text] of Object.entries(files)) writeFileSync(join(box.dir, name), text);
			const run = start(kind, box, [...flags, "-p", " and this"]);
			run.child.stdin.end("piped text\n");
			assert.equal(await run.exit, 0, run.stderr);
			sent[kind] = normal(requests.at(-1).messages, box);
		}
		assert.deepEqual(sent.rust, sent.js, JSON.stringify(files));
	}
});


test("both cores resolve session headers, refuse ambiguous prefixes and retain dedicated desktop history", async () => {
	for (const kind of ["rust", "js"]) {
		const box = sandbox();
		const folder = join(box.dir, "shared");
		mkdirSync(folder);
		const write = (file, id, cwd = box.cwd) => writeFileSync(file, JSON.stringify({
			type: "session", id, version: 3, timestamp: new Date().toISOString(), cwd,
		}) + "\n");
		write(join(folder, "a_foo_bar.jsonl"), "foo_bar");
		write(join(folder, "b_foo_baz.jsonl"), "foo_baz");
		// On macOS a cwd below /var is reported by the child below /private/var.
		// Reproduce the alias on Linux too, keeping the stored header spelling.
		const alias = join(box.dir, "work-alias");
		if (process.platform !== "win32") symlinkSync(box.cwd, alias, "dir");
		write(join(folder, "renamed.jsonl"), "bar", process.platform === "win32" ? box.cwd : alias);
		write(join(folder, "wrong_foreign.jsonl"), "foreign", box.dir);
		const open = async (args, extra = {}) => {
			const run = start(kind, box, ["--mode", "rpc", ...args], { PI_CODING_AGENT_SESSION_DIR: folder, ...extra });
			const { data } = await run.ask({ id: "state", type: "get_state" });
			assert.equal(await run.close(), 0, run.stderr);
			return data;
		};
		const exact = await open(["--session-id", "bar"]);
		assert.equal(exact.sessionId, "bar");
		assert.equal(exact.sessionFile, join(folder, "renamed.jsonl"));
		assert.equal((await open(["--session", "foo_bar"])).sessionId, "foo_bar");
		assert.equal((await open(["--session", "ba"])).sessionId, "bar");
		const fresh = await open(["--session-id", "foreign"]);
		assert.equal(fresh.sessionId, "foreign");
		assert.notEqual(fresh.sessionFile, join(folder, "wrong_foreign.jsonl"));
		const ambiguous = await print(kind, box, ["--mode", "rpc", "--session", "foo_", "--session-dir", folder]);
		assert.notEqual(ambiguous.code, 0);
		assert.match(ambiguous.stderr, /multiple sessions/i);
		assert.equal(existsSync(join(box.cwd, "foo_")), false);
		for (const other of ["north", "south"]) {
			const remote = join(box.agent, "sessions", other);
			mkdirSync(remote, { recursive: true });
			write(join(remote, "history.jsonl"), "away_" + other, box.dir);
		}
		const elsewhere = await print(kind, box, ["--mode", "rpc", "--session", "away_"]);
		assert.notEqual(elsewhere.code, 0);
		assert.match(elsewhere.stderr, /multiple sessions/i);
		const dedicated = join(box.dir, "transcripts", "desk");
		mkdirSync(dedicated, { recursive: true });
		const original = join(dedicated, "moved_desk.jsonl");
		write(original, "desk", box.dir);
		assert.equal((await open(["--session-id", "desk", "--session-dir", dedicated], { PI_DESKTOP_SESSION: "1" })).sessionFile, original);
	}
});

test("desktop edit diffs reach live events, final results and reopened history", async () => {
	script = request => request.messages.at(-1).role === "tool" ? say("done")
		: call("edit", { path: "note.txt", edits: [{ oldText: "the note", newText: "revised note" }] });
	const box = sandbox();
	const flags = ["--mode", "rpc", "--session-id", "desk-edit", "--session-dir", join(box.dir, "transcripts"), "--no-approve"];
	const open = () => start("rust", box, flags, { PI_DESKTOP_SESSION: "1" });
	const run = open();
	await run.ask({ id: "p", type: "prompt", message: "edit note" });
	await run.until(record => record.type === "agent_settled");
	await run.close();
	assert.equal(readFileSync(join(box.cwd, "note.txt"), "utf8").trim(), "revised note");
	const live = run.records.find(record => record.type === "tool_execution_end");
	const final = run.records.find(record => record.type === "message_end" && record.message.role === "toolResult").message;
	assert.match(live.diff, /revised note/);
	assert.equal(live.result.diff, undefined);
	const reopened = open();
	const history = await reopened.ask({ id: "h", type: "get_messages", projection: "desktop", limit: 80 });
	await reopened.close();
	for (const result of [live, final, history.data.messages.find(m => m.role === "toolResult")]) {
		assert.equal(result.diff, live.diff);
		assert.equal(result.firstChangedLine, 1);
		assert.equal(result.details, undefined);
	}
});
