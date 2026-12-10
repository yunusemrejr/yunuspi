// `yunuspi-core` with an extension host: compaction asks the host for credentials like a turn does, and a model the
// core does not speak natively summarises through the host's `stream` (tests/fixtures/hello-host.mjs stands in for it).
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, test } from "node:test";
import { fileURLToPath } from "node:url";

const workspace = fileURLToPath(new URL("..", import.meta.url));
const rustCli = join(process.env.CARGO_TARGET_DIR ?? join(workspace, "target"), "debug", "yunuspi-core");
const fixture = join(workspace, "tests/fixtures/hello-host.mjs");
const root = mkdtempSync(join(tmpdir(), "yp-core-compact-"));

// A fake OpenAI-completions server: every request is kept, the answer is the summary for a request without tools.
const seen = [];
const sse = (events) => events.map((data) => `data: ${JSON.stringify(data)}\n\n`).join("") + "data: [DONE]\n\n";
const completion = (text) =>
	sse([
		{ id: "c1", object: "chat.completion.chunk", model: "m1", choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] },
		{ id: "c1", object: "chat.completion.chunk", model: "m1", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
		{ id: "c1", object: "chat.completion.chunk", model: "m1", choices: [], usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 } },
	]);
const server = createServer((req, res) => {
	let body = "";
	req.on("data", (data) => (body += data));
	req.on("end", () => {
		const request = { url: req.url, headers: req.headers, body: JSON.parse(body) };
		seen.push(request);
		res.writeHead(200, { "content-type": "text/event-stream" });
		res.end(completion(request.body.tools?.length ? "fine" : "SUMMARY FROM THE NATIVE MODEL"));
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
const assistant = (text) => ({ role: "assistant", content: [{ type: "text", text }], api: "anthropic-messages", provider: "anth", model: "claude-x", usage, stopReason: "stop", timestamp: 1 });
const hostModel = (fields) => ({
	name: fields.id, reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 16384, ...fields,
});

const children = new Set();
afterEach(() => {
	for (const child of children) child.kill("SIGKILL");
	children.clear();
});

/**
 * Starts an RPC session on the stand-in host, with the model the host lists. `hostScript` scripts the host; the
 * agent directory holds no key at all, so every key the requests carry comes from the host.
 */
function start({ model, hostScript }) {
	const dir = mkdtempSync(join(root, "run-"));
	const agent = join(dir, "agent");
	const cwd = join(dir, "work");
	mkdirSync(agent);
	mkdirSync(cwd);
	writeFileSync(join(agent, "models.json"), JSON.stringify({ providers: {} }), { mode: 0o600 });
	writeFileSync(join(agent, "settings.json"), JSON.stringify({ compaction: { keepRecentTokens: 1 } }));
	const log = join(dir, "host.log");
	const scriptFile = join(dir, "script.json");
	const catalog = { models: [model], available: [{ provider: model.provider, id: model.id }], errors: [] };
	writeFileSync(scriptFile, JSON.stringify({ $models: { answer: catalog }, ...hostScript }));
	seen.length = 0;
	const env = { PATH: process.env.PATH, HOME: dir, PI_CODING_AGENT_DIR: agent, PI_OFFLINE: "1", PI_WORKING_NOTES: "off", YUNUSPI_EXTENSION_HOST: fixture, HELLO_HOST_LOG: log, HELLO_HOST_SCRIPT: scriptFile };
	const child = spawn(rustCli, ["--mode", "rpc", "--provider", model.provider, "--model", model.id], { cwd, env });
	children.add(child);
	const run = { dir, agent, records: [], stderr: "" };
	let rest = "";
	const waiting = [];
	child.stdout.on("data", (data) => {
		rest += data;
		const lines = rest.split("\n");
		rest = lines.pop();
		for (const line of lines) if (line.startsWith("{")) run.records.push(JSON.parse(line));
		for (const check of [...waiting]) check();
	});
	child.stderr.on("data", (data) => (run.stderr += data));
	run.exit = new Promise((done) => child.on("close", done));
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
	run.ask = (command) => {
		child.stdin.write(`${JSON.stringify(command)}\r\n`);
		return run.until((r) => r.type === "response" && r.id === command.id);
	};
	run.close = () => {
		child.stdin.end();
		return run.exit;
	};
	run.hostLog = () => readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line));
	run.requests = (method) => run.hostLog().filter((entry) => entry.t === "req" && entry.m === method);
	return run;
}

/** Two answered turns, then the `compact` command's response. */
async function compactAfterTwoTurns(run) {
	for (const id of ["one", "two"]) {
		run.records.length = 0;
		const sent = await run.ask({ id, type: "prompt", message: `question ${id}` });
		assert.equal(sent.success, true, sent.error);
		await run.until((r) => r.type === "agent_settled");
	}
	run.records.length = 0;
	return run.ask({ id: "c", type: "compact" });
}

const sessionEntries = (run) => {
	const base = join(run.agent, "sessions");
	const folder = join(base, readdirSync(base)[0]);
	const [file] = readdirSync(folder).filter((name) => name.endsWith(".jsonl"));
	return readFileSync(join(folder, file), "utf8").trim().split("\n").map((line) => JSON.parse(line));
};

test("compaction of a model only the host knows sends the key the host hands out", async () => {
	const model = hostModel({ id: "ext-m", provider: "ext", api: "openai-completions", baseUrl: `${origin}/v1` });
	const run = start({ model, hostScript: { $auth: { answer: { ok: true, apiKey: "sk-fake-from-host", headers: { "x-extra": "1" } } } } });
	const compacted = await compactAfterTwoTurns(run);
	assert.equal(compacted.success, true, compacted.error);
	assert.match(compacted.data.summary, /SUMMARY FROM THE NATIVE MODEL/);
	// Each summary request of the compaction asks the host again, like each turn does.
	const summaries = seen.slice(2);
	assert.ok(summaries.length >= 1 && summaries.every((request) => !request.body.tools?.length));
	for (const request of summaries) {
		assert.equal(request.headers.authorization, "Bearer sk-fake-from-host");
		assert.equal(request.headers["x-extra"], "1");
	}
	assert.deepEqual(run.requests("auth").map((entry) => entry.p), Array(seen.length).fill({ provider: "ext", modelId: "ext-m" }));
	assert.ok(run.records.some((r) => r.type === "compaction_end" && !r.errorMessage));
	await run.close();
	assert.ok(sessionEntries(run).some((entry) => entry.type === "compaction"));
});

test("compaction of a model of another wire format summarises through the host's stream", async () => {
	const model = hostModel({ id: "claude-x", provider: "anth", api: "anthropic-messages", baseUrl: origin });
	const stream = (text) => ({ events: [], answer: assistant(text) });
	const run = start({ model, hostScript: { $stream: [stream("fine"), stream("fine"), stream("SUMMARY FROM THE HOST")] } });
	const compacted = await compactAfterTwoTurns(run);
	assert.equal(compacted.success, true, compacted.error);
	assert.match(compacted.data.summary, /SUMMARY FROM THE HOST/);
	assert.equal(seen.length, 0);
	const streams = run.requests("stream");
	assert.ok(streams.length >= 3);
	const { p } = streams[2];
	assert.equal(p.model.api, "anthropic-messages");
	assert.deepEqual(p.context.tools, []);
	assert.match(p.context.messages[0].content[0].text, /question one/);
	assert.equal(p.options.cacheRetention, "none");
	assert.equal(p.options.retryOwner, "session");
	assert.ok(p.options.maxTokens > 0);
	assert.deepEqual(run.requests("auth"), []);
	await run.close();
	assert.ok(sessionEntries(run).some((entry) => entry.type === "compaction" && /SUMMARY FROM THE HOST/.test(entry.summary)));
});

test("a refusal from the host's auth is the compaction error", async () => {
	const model = hostModel({ id: "ext-m", provider: "ext", api: "openai-completions", baseUrl: `${origin}/v1` });
	const run = start({ model, hostScript: { $auths: [{ ok: true, apiKey: "sk-fake-from-host" }, { ok: true, apiKey: "sk-fake-from-host" }, { ok: false, error: "No API key for ext. Run /login." }] } });
	const compacted = await compactAfterTwoTurns(run);
	assert.equal(compacted.success, false);
	assert.match(compacted.error, /No API key for ext\. Run \/login\./);
	const end = run.records.find((r) => r.type === "compaction_end");
	assert.match(end.errorMessage, /^Compaction failed: .*No API key for ext\. Run \/login\./);
	// Only the two turns reached the provider.
	assert.equal(seen.length, 2);
	await run.close();
	assert.ok(!sessionEntries(run).some((entry) => entry.type === "compaction"));
});

// What the handlers of session_before_compact, session_compact and session_compact_failed see and decide.
const nativeModel = () => hostModel({ id: "ext-m", provider: "ext", api: "openai-completions", baseUrl: `${origin}/v1` });
const withKey = { $auth: { answer: { ok: true, apiKey: "sk-fake-from-host" } } };
const events = (run, type) => run.requests("emit").map((entry) => entry.p.event).filter((event) => event.type === type);

test("handlers hear of a compaction before and after it", async () => {
	const run = start({ model: nativeModel(), hostScript: withKey });
	const compacted = await compactAfterTwoTurns(run);
	assert.equal(compacted.success, true, compacted.error);
	const [before] = events(run, "session_before_compact");
	assert.equal(before.reason, "manual");
	assert.equal(before.willRetry, false);
	assert.ok(before.preparation.messagesToSummarize.length > 0);
	assert.equal(typeof before.preparation.firstKeptEntryId, "string");
	assert.equal(before.branchEntries, undefined, "the host holds the branch; it is not sent again");
	assert.deepEqual(run.requests("handlers").map((entry) => entry.p), [{ event: "session_before_compact" }]);
	const [after] = events(run, "session_compact");
	assert.equal(after.compactionEntry.type, "compaction");
	assert.match(after.compactionEntry.summary, /SUMMARY FROM THE NATIVE MODEL/);
	assert.equal(after.fromExtension, false);
	assert.equal(after.reason, "manual");
	assert.deepEqual(events(run, "session_compact_failed"), []);
	await run.close();
});

test("a handler that cancels the compaction ends it as stopped and the others hear it failed", async () => {
	const run = start({ model: nativeModel(), hostScript: { ...withKey, session_before_compact: { answer: { cancel: true } } } });
	const compacted = await compactAfterTwoTurns(run);
	assert.equal(compacted.success, false);
	assert.match(compacted.error, /Compaction cancelled/);
	const end = run.records.find((r) => r.type === "compaction_end");
	assert.equal(end.aborted, true);
	assert.equal(end.errorMessage, undefined);
	const [failed] = events(run, "session_compact_failed");
	assert.deepEqual({ reason: failed.reason, aborted: failed.aborted, errorMessage: failed.errorMessage }, { reason: "manual", aborted: true, errorMessage: undefined });
	assert.equal(seen.length, 2, "no summary was asked for");
	await run.close();
	assert.ok(!sessionEntries(run).some((entry) => entry.type === "compaction"));
});

test("a host that says no handler wants session_before_compact is not sent the preparation", async () => {
	const run = start({ model: nativeModel(), hostScript: { ...withKey, $handlers: { answer: { has: false } } } });
	const compacted = await compactAfterTwoTurns(run);
	assert.equal(compacted.success, true, compacted.error);
	assert.deepEqual(events(run, "session_before_compact"), []);
	assert.equal(events(run, "session_compact").length, 1);
	await run.close();
});

test("what a handler adds to the preparation is summarised, and a compaction it supplies must name a kept entry", async () => {
	const plan = { role: "user", content: [{ type: "text", text: "PLAN KEPT FOR THE SUMMARY" }], timestamp: 1 };
	const run = start({ model: nativeModel(), hostScript: { ...withKey, session_before_compact: { answer: { preparation: { messagesToSummarize: [plan] } } } } });
	const compacted = await compactAfterTwoTurns(run);
	assert.equal(compacted.success, true, compacted.error);
	// The history is one summary request, a split turn's start another.
	const asked = seen.slice(2).map((request) => JSON.stringify(request.body));
	const history = asked.find((body) => body.includes("PLAN KEPT FOR THE SUMMARY"));
	assert.ok(history, "the plan reached a summary request");
	assert.ok(!history.includes("question one"), "the conversation it replaced did not");
	await run.close();

	const supplied = start({ model: nativeModel(), hostScript: { ...withKey, session_before_compact: { answer: { compaction: { summary: "EXTENSION SUMMARY", firstKeptEntryId: "no-such-entry", tokensBefore: 10 } } } } });
	const refused = await compactAfterTwoTurns(supplied);
	assert.equal(refused.success, false);
	assert.match(refused.error, /Invalid compaction result; keeping existing history/);
	assert.equal(seen.length, 2);
	await supplied.close();
});

test("abort and a new session reach the handlers, and a handler can refuse the new session", async () => {
	const run = start({ model: nativeModel(), hostScript: withKey });
	assert.equal((await run.ask({ id: "a", type: "abort" })).success, true);
	await new Promise((done) => setTimeout(done, 300));
	assert.deepEqual(events(run, "session_abort").map((event) => event.reason), ["user"]);
	const renewed = await run.ask({ id: "n", type: "new_session" });
	assert.equal(renewed.data.cancelled, false);
	assert.deepEqual(events(run, "session_before_switch").map((event) => event.reason), ["new"]);
	await run.close();

	const refusing = start({ model: nativeModel(), hostScript: { ...withKey, session_before_switch: { answer: { cancel: true } } } });
	const refused = await refusing.ask({ id: "n", type: "new_session" });
	assert.equal(refused.success, true);
	assert.equal(refused.data.cancelled, true);
	assert.deepEqual(refusing.records.filter((r) => r.type === "session_start"), []);
	assert.deepEqual(events(refusing, "session_start").map((event) => event.reason), ["startup"]);
	await refusing.close();
});
