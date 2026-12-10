// A session that loses its route keeps going: transient failures are retried with a fresh budget after every
// good response, a connection cut in the middle of an answer repeats the same request without the partial text,
// and a route that waiting cannot fix hands the same message to another model with one notice. Print mode says
// the same in one line on standard error, so a command line that waits shows why.
// yunuspi-core in rpc mode, extensions off, against a scripted OpenAI-style server. Synthetic content only.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, test } from "node:test";
import { fileURLToPath } from "node:url";

const workspace = fileURLToPath(new URL("..", import.meta.url));
const rustCli = join(process.env.CARGO_TARGET_DIR ?? join(workspace, "target"), "debug", "yunuspi-core");
const root = mkdtempSync(join(tmpdir(), "yp-retry-"));

const chunk = (delta, finish = null) => `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", model: "m1", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
const usage = `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", model: "m1", choices: [], usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 } })}\n\ndata: [DONE]\n\n`;
const say = (text) => ({ body: chunk({ role: "assistant", content: text }) + chunk({}, "stop") + usage });
const read = () => ({ body: chunk({ role: "assistant", tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "read", arguments: JSON.stringify({ path: "note.txt" }) } }] }) + chunk({}, "tool_calls") + usage });
const rejected = (status, message, headers = {}) => ({ status, message, headers });
const cut = (partial) => ({ body: chunk({ role: "assistant", content: partial }), cut: true });

let script;
const requests = [];
const server = createServer((req, res) => {
	let body = "";
	req.on("data", (data) => (body += data));
	req.on("end", async () => {
		const request = JSON.parse(body);
		requests.push(request);
		const reply = await script(request, requests.length - 1);
		if (reply.status) {
			res.writeHead(reply.status, { "content-type": "application/json", ...reply.headers });
			res.end(JSON.stringify({ error: { message: reply.message } }));
		} else if (reply.cut) {
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.write(reply.body);
			setTimeout(() => res.destroy(), 30);
		} else {
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.end(reply.body);
		}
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

/** `routes` are `[provider, model]` pairs; every provider is the same scripted server, told apart by the model. */
function sandbox(settings = {}, routes = [["fake", "m1"], ["other", "m2"]]) {
	const dir = mkdtempSync(join(root, "run-"));
	const agent = join(dir, "agent");
	const cwd = join(dir, "work");
	mkdirSync(agent);
	mkdirSync(cwd);
	writeFileSync(join(cwd, "note.txt"), "the note\n");
	const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
	const providers = {};
	for (const [name, id] of routes) (providers[name] ??= { baseUrl, api: "openai-completions", apiKey: "sk-test-4711", models: [] }).models.push({ id, contextWindow: 100_000 });
	writeFileSync(join(agent, "models.json"), JSON.stringify({ providers }), { mode: 0o600 });
	writeFileSync(join(agent, "settings.json"), JSON.stringify({ defaultProvider: "fake", defaultModel: "m1", retry: { baseDelayMs: 5, cooldownDelayMs: 60 }, ...settings }));
	return { dir, agent, cwd };
}

const children = new Set();
afterEach(() => {
	for (const child of children) child.kill("SIGKILL");
	children.clear();
});

function start(box) {
	const child = spawn(rustCli, ["--no-extensions", "--mode", "rpc"], { cwd: box.cwd, env: { PATH: process.env.PATH, HOME: box.dir, PI_CODING_AGENT_DIR: box.agent, PI_OFFLINE: "1" } });
	children.add(child);
	const run = { records: [], stderr: "" };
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
		child.stdin.write(`${JSON.stringify(command)}\n`);
		return run.until((r) => r.type === "response" && r.id === command.id);
	};
	run.settled = () => run.until((r) => r.type === "agent_settled");
	run.close = () => {
		child.stdin.end();
		return new Promise((done) => child.on("close", done));
	};
	return run;
}

const finalText = async (run) => {
	const { data } = await run.ask({ id: "m", type: "get_messages" });
	const last = data.messages.at(-1);
	return { messages: data.messages, text: last.content?.map?.((part) => part.text ?? "").join("") ?? "", stop: last.stopReason };
};
const events = (run, type) => run.records.filter((r) => r.type === type);
const at = (run, match) => run.records.findIndex(match);
/** What the session file holds, entry by entry. */
const sessionEntries = (box) => {
	const dir = join(box.agent, "sessions");
	const folder = join(dir, readdirSync(dir)[0]);
	return readFileSync(join(folder, readdirSync(folder)[0]), "utf8").trim().split("\n").map((line) => JSON.parse(line));
};

test("a rate limit that comes back later in the same run is retried with a full budget", async () => {
	const from = requests.length;
	// Turn 1 reads; the first limit hits turn 2; two good turns follow; the second limit hits turn 5.
	const plan = [read, () => rejected(429, "slow down, try shortly"), read, read, () => rejected(429, "slow down, try shortly"), () => say("done")];
	script = (_request, index) => plan[index - from]();
	const run = start(sandbox());
	await run.ask({ id: "p", type: "prompt", message: "go" });
	await run.settled();
	const { text, stop } = await finalText(run);
	assert.equal(text, "done");
	assert.equal(stop, "stop");
	assert.equal(requests.length - from, 6);
	const starts = events(run, "auto_retry_start");
	assert.equal(starts.length, 2, "each limit is retried once");
	assert.deepEqual(starts.map((e) => e.attempt), [1, 1], "the second series starts from one again");
	assert.ok(starts.every((e) => e.rateLimited === true && /rate-limiting/.test(e.reason)), JSON.stringify(starts));
	assert.deepEqual(events(run, "auto_retry_end").map((e) => e.success), [true, true]);
	const held = events(run, "agent_end").filter((e) => e.willRetry);
	assert.ok(held.length >= 2, "the end of a failed turn says a retry follows");
	assert.ok(held.every((e) => /rate-limiting/.test(e.reason)), "and why, in words an app can show while it waits");
	await run.close();
});

test("a connection cut in the middle of an answer repeats the same request and keeps no partial text", async () => {
	const from = requests.length;
	script = (_request, index) => (index - from === 0 ? cut("Half of an ans") : say("A whole answer"));
	const box = sandbox();
	const run = start(box);
	await run.ask({ id: "p", type: "prompt", message: "say it" });
	await run.settled();
	const { messages, text } = await finalText(run);
	assert.equal(text, "A whole answer");
	assert.deepEqual(messages.map((m) => m.role), ["user", "assistant"], "the cut answer is not a turn of the conversation");
	assert.equal(requests.length - from, 2);
	assert.deepEqual(requests.at(-1).messages, requests[from].messages, "the same request was sent again");
	assert.doesNotMatch(JSON.stringify(requests.at(-1)), /Half of an ans/);
	const [first] = events(run, "auto_retry_start");
	assert.equal(first.failureKind, "connection");
	assert.match(run.records.find((r) => r.type === "notice").text, /connection to fake was lost, retrying in \d+ s/i);
	await run.close();
	// The session file keeps the cut answer at most once, as the failed response, and the whole answer once.
	const saved = sessionEntries(box).filter((entry) => entry.type === "message");
	assert.ok(saved.filter((entry) => JSON.stringify(entry).includes("Half of an ans")).length <= 1, "the partial text is not saved twice");
	assert.equal(saved.filter((entry) => JSON.stringify(entry).includes("A whole answer")).length, 1);
});

for (const [status, text, word] of [[402, "", /payment required \(402\)/], [401, "invalid api key", /rejected the key/], [404, "No endpoints found for m1", /no route for m1/]]) {
	test(`a ${status} on the first model continues the same message on another model, with one notice`, async () => {
		const from = requests.length;
		script = (request) => (request.model === "m1" ? rejected(status, text) : say("answered by the second"));
		const box = sandbox();
		const run = start(box);
		await run.ask({ id: "p", type: "prompt", message: "please answer" });
		await run.settled();
		assert.equal((await finalText(run)).text, "answered by the second");
		assert.deepEqual(requests.slice(from).map((r) => r.model), ["m1", "m2"]);
		const notices = events(run, "notice").filter((n) => /Switched from/.test(n.text));
		assert.equal(notices.length, 1);
		assert.match(notices[0].text, /fake\/m1/);
		assert.match(notices[0].text, /other\/m2/);
		assert.match(notices[0].text, word);
		const { data } = await run.ask({ id: "s", type: "get_state" });
		assert.equal(data.model.id, "m2");
		await run.close();
		const lines = sessionEntries(box);
		assert.ok(lines.some((e) => e.type === "model_change" && e.modelId === "m2"));
		assert.ok(lines.some((e) => e.type === "custom_message" && e.customType === "route-fallback" && e.excludeFromContext === true));
	});
}

test("a rate limit that asks for a long wait moves on to another model", async () => {
	const from = requests.length;
	script = (request) => (request.model === "m1" ? rejected(429, "rate limited", { "retry-after": "3600" }) : say("elsewhere"));
	const run = start(sandbox());
	await run.ask({ id: "p", type: "prompt", message: "go" });
	await run.settled();
	assert.equal((await finalText(run)).text, "elsewhere");
	assert.deepEqual(requests.slice(from).map((r) => r.model), ["m1", "m2"]);
	await run.close();
});

test("with no other model the run stops and says what failed and what to do", async () => {
	const from = requests.length;
	script = () => rejected(402, "");
	// A second model of the same provider shares the account that has no funds, so it is no way out.
	const run = start(sandbox({}, [["fake", "m1"], ["fake", "m2"]]));
	await run.ask({ id: "p", type: "prompt", message: "go" });
	await run.settled();
	assert.equal(requests.length - from, 1, "a payment problem is not retried");
	const stop = events(run, "notice").find((n) => n.tone === "error");
	assert.match(stop.text, /Fake refused: payment required \(402\), and no other model/);
	assert.match(stop.text, /Add credits or a key for fake/);
	await run.close();
});

test("when every model fails each is tried once, then the run stops", async () => {
	const from = requests.length;
	script = () => rejected(402, "");
	const run = start(sandbox({}, [["fake", "m1"], ["other", "m2"], ["third", "m3"]]));
	await run.ask({ id: "p", type: "prompt", message: "go" });
	await run.settled();
	assert.deepEqual(requests.slice(from).map((r) => r.model).sort(), ["m1", "m2", "m3"]);
	assert.equal(events(run, "notice").filter((n) => n.tone === "error").length, 1);
	await run.close();
});

/** `-p` text mode: the answer goes to standard output, everything the run did on its own to standard error. */
function printed(box, prompt) {
	const child = spawn(rustCli, ["--no-extensions", "-p", prompt], { cwd: box.cwd, env: { PATH: process.env.PATH, HOME: box.dir, PI_CODING_AGENT_DIR: box.agent, PI_OFFLINE: "1" } });
	children.add(child);
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error("print mode did not finish")), 20_000);
		let out = "";
		let err = "";
		child.stdout.on("data", (data) => (out += data));
		child.stderr.on("data", (data) => (err += data));
		child.on("close", (code) => {
			clearTimeout(timer);
			resolve({ out, err, code });
		});
	});
}

test("print mode tells on standard error that it waits for a lost connection, and why", async () => {
	const from = requests.length;
	script = (_request, index) => (index - from === 0 ? cut("Half of an ans") : say("A whole answer"));
	const { out, err, code } = await printed(sandbox(), "say it");
	assert.equal(code, 0);
	assert.equal(out.trim(), "A whole answer");
	assert.match(err, /connection to fake was lost, retrying in \d+ s \(attempt 1 of 12\)/i);
	assert.doesNotMatch(out, /retrying/);
});

test("print mode names both models on standard error when it moves to another route", async () => {
	const from = requests.length;
	script = (request) => (request.model === "m1" ? rejected(402, "") : say("answered by the second"));
	const { out, err, code } = await printed(sandbox(), "go");
	assert.equal(code, 0);
	assert.equal(out.trim(), "answered by the second");
	assert.match(err, /Fake refused: payment required \(402\)\. Switched from fake\/m1 to other\/m2/);
	assert.equal(requests.slice(from).length, 2);
});

test("a failed run is not announced as over while another model is chosen", async () => {
	const from = requests.length;
	script = (request) => (request.model === "m1" ? rejected(500, "internal error") : say("answered by the second"));
	const run = start(sandbox());
	await run.ask({ id: "p", type: "prompt", message: "go" });
	await run.settled();
	assert.deepEqual(requests.slice(from).map((r) => r.model), ["m1", "m1", "m1", "m1", "m2"]);
	const ends = events(run, "agent_end");
	assert.deepEqual(ends.map((e) => e.willRetry), [true, true, true, true, false], "the run that gave up on m1 says a new try follows");
	assert.match(ends[3].reason, /server error \(500\)/);
	assert.deepEqual(events(run, "auto_retry_end").filter((e) => e.success === false), [], "the series that moved on did not fail");
	const gave = run.records.indexOf(ends[3]);
	const next = at(run, (r, i) => i > gave && r.type === "agent_start");
	assert.ok(gave < next && run.records.slice(gave, next).every((r) => r.type !== "agent_settled"), "the turn stays open until the next model starts");
	assert.ok(run.records.slice(gave, next).some((r) => r.type === "notice" && /Switched from fake\/m1 to other\/m2/.test(r.text)));
	await run.close();
});

test("when no other model can answer the end of the failed run is announced, then the failed series", async () => {
	script = () => rejected(500, "internal error");
	const run = start(sandbox({}, [["fake", "m1"]]));
	await run.ask({ id: "p", type: "prompt", message: "go" });
	await run.settled();
	const ends = events(run, "agent_end");
	assert.deepEqual(ends.map((e) => e.willRetry), [true, true, true, false]);
	const last = run.records.indexOf(ends[3]);
	const failed = at(run, (r) => r.type === "auto_retry_end" && r.success === false);
	const stop = at(run, (r) => r.type === "notice" && r.tone === "error");
	assert.ok(last >= 0 && last < failed && failed < stop, `agent_end ${last}, auto_retry_end ${failed}, notice ${stop}`);
	await run.close();
});

test("a provider whose key was refused stays out for the rest of the run, even after another provider fails", async () => {
	const from = requests.length;
	script = (request) => (request.model === "m1" ? rejected(401, "invalid api key") : request.model === "m2" ? rejected(402, "") : say("from the third provider"));
	const box = sandbox({ enabledModels: ["other/m2", "fake/m3", "third/m4"] }, [["fake", "m1"], ["other", "m2"], ["fake", "m3"], ["third", "m4"]]);
	const run = start(box);
	await run.ask({ id: "p", type: "prompt", message: "go" });
	await run.settled();
	assert.deepEqual(requests.slice(from).map((r) => r.model), ["m1", "m2", "m4"], "fake/m3 would use the key that was refused");
	assert.equal((await finalText(run)).text, "from the third provider");
	await run.close();
});

test("an exhausted limit on one model leaves the other models of that provider to try", async () => {
	const from = requests.length;
	script = (request) => (request.model === "m1" ? rejected(429, "rate limited", { "retry-after": "3600" }) : say("same provider, other model"));
	const run = start(sandbox({}, [["fake", "m1"], ["fake", "m5"]]));
	await run.ask({ id: "p", type: "prompt", message: "go" });
	await run.settled();
	assert.deepEqual(requests.slice(from).map((r) => r.model), ["m1", "m5"]);
	assert.equal((await finalText(run)).text, "same provider, other model");
	await run.close();
});
