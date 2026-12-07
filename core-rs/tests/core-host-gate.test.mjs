// Defects an integration run with the real agent found in `yunuspi-core`: model ids of the form `provider/id`
// (how subagent children are started) and `get_state` right after `agent_end`. A fake OpenAI-style server
// answers; with a host, tests/fixtures/hello-host.mjs stands in for it.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

const workspace = fileURLToPath(new URL("..", import.meta.url));
const rustCli = join(process.env.CARGO_TARGET_DIR ?? join(workspace, "target"), "debug", "yunuspi-core");
const fixture = join(workspace, "tests/fixtures/hello-host.mjs");
const root = mkdtempSync(join(tmpdir(), "yp-core-gate-"));

const sse = (events) => events.map((data) => `data: ${JSON.stringify(data)}\n\n`).join("");
const completion = (text) =>
	sse([
		{ id: "c1", object: "chat.completion.chunk", model: "m", choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] },
		{ id: "c1", object: "chat.completion.chunk", model: "m", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
		{ id: "c1", object: "chat.completion.chunk", model: "m", choices: [], usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 } },
	]) + "data: [DONE]\n\n";
const server = createServer((req, res) => {
	req.resume();
	req.on("end", () => {
		res.writeHead(200, { "content-type": "text/event-stream" });
		res.end(completion("ok"));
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

/** An agent directory whose `models.json` has the providers, with the fake server as their base URL. */
function sandbox(providers) {
	const dir = mkdtempSync(join(root, "run-"));
	const agent = join(dir, "agent");
	const cwd = join(dir, "work");
	mkdirSync(agent);
	mkdirSync(cwd);
	const configured = Object.fromEntries(
		Object.entries(providers).map(([name, ids]) => [name, { baseUrl: `${origin}/v1`, api: "openai-completions", apiKey: "sk-test", models: ids.map((id) => ({ id })) }]),
	);
	writeFileSync(join(agent, "models.json"), JSON.stringify({ providers: configured }), { mode: 0o600 });
	return { dir, agent, cwd, env: { PATH: process.env.PATH, HOME: dir, PI_CODING_AGENT_DIR: agent, PI_OFFLINE: "1", PI_WORKING_NOTES: "off" } };
}

/** Runs a json-mode prompt; the assistant message of the answer, or the failure. */
async function ask(box, args, env = {}) {
	const child = spawn(rustCli, ["--mode", "json", "--no-session", ...args, "hi"], { cwd: box.cwd, env: { ...box.env, ...env } });
	let stdout = "";
	let stderr = "";
	child.stdout.on("data", (data) => (stdout += data));
	child.stderr.on("data", (data) => (stderr += data));
	const status = await new Promise((done) => child.on("close", done));
	const events = stdout.split("\n").filter((line) => line.startsWith("{")).map((line) => JSON.parse(line));
	const message = events.findLast((event) => event.type === "message_end" && event.message.role === "assistant")?.message;
	return { status, stderr, message };
}

const CASES = [
	["--provider and a model id that repeats the provider, as a subagent child is started", ["--provider", "fake", "--model", "fake/m1"], ["fake", "m1"]],
	["--model provider/id without --provider", ["--model", "fake/m1"], ["fake", "m1"]],
	["--provider with an id that has a slash", ["--provider", "openrouter", "--model", "qwen/q1"], ["openrouter", "qwen/q1"]],
	["--provider with a slash id that repeats the provider", ["--provider", "openrouter", "--model", "openrouter/qwen/q1"], ["openrouter", "qwen/q1"]],
	["--model provider/slash-id without --provider", ["--model", "openrouter/qwen/q1"], ["openrouter", "qwen/q1"]],
	["--model with a slash id and no provider", ["--model", "qwen/q1"], ["openrouter", "qwen/q1"]],
	["the provider name in another case", ["--provider", "OpenRouter", "--model", "openrouter/qwen/q1"], ["openrouter", "qwen/q1"]],
];

for (const [name, args, [provider, id]] of CASES) {
	for (const host of [false, true]) {
		test(`${name} (${host ? "extension host" : "no extensions"})`, async () => {
			const box = sandbox({ fake: ["m1"], openrouter: ["qwen/q1"] });
			const result = await ask(box, host ? args : ["--no-extensions", ...args], host ? { YUNUSPI_EXTENSION_HOST: fixture } : {});
			assert.equal(result.status, 0, result.stderr);
			assert.deepEqual([result.message?.provider, result.message?.model], [provider, id], result.stderr);
		});
	}
}

test("a model that no provider lists is still refused, naming what was asked", async () => {
	const box = sandbox({ fake: ["m1"] });
	const result = await ask(box, ["--no-extensions", "--provider", "fake", "--model", "fake/nope"]);
	assert.notEqual(result.status, 0);
	assert.match(result.stderr, /Model not found: fake\/fake\/nope|Model not found: fake\/nope/);
});

/** An RPC core the test talks to line by line. */
class Rpc {
	constructor(box, args = []) {
		this.lines = [];
		this.waiters = [];
		this.stderr = "";
		this.child = spawn(rustCli, ["--mode", "rpc", "--no-session", ...args], { cwd: box.cwd, env: box.env });
		this.child.stderr.on("data", (data) => (this.stderr += data));
		let buffered = "";
		this.child.stdout.setEncoding("utf8");
		this.child.stdout.on("data", (chunk) => {
			buffered += chunk;
			for (let at = buffered.indexOf("\n"); at >= 0; at = buffered.indexOf("\n")) {
				const line = buffered.slice(0, at);
				buffered = buffered.slice(at + 1);
				if (line.startsWith("{")) this.lines.push(JSON.parse(line));
			}
			this.waiters = this.waiters.filter((check) => !check());
		});
		this.exited = new Promise((done) => this.child.on("close", done));
	}

	send(command) {
		this.child.stdin.write(`${JSON.stringify(command)}\n`);
	}

	next(match, what, from = 0) {
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => this.child.kill() || reject(new Error(`no ${what}; stderr ${this.stderr}`)), 20_000);
			const check = () => {
				const found = this.lines.slice(from).find(match);
				if (found) clearTimeout(timer), resolve(found);
				return Boolean(found);
			};
			if (!check()) this.waiters.push(check);
		});
	}

	async finish() {
		this.child.stdin.end();
		await this.exited;
	}
}

for (const host of [false, true]) {
	test(`get_state right after agent_end says the agent is no longer streaming (${host ? "extension host" : "no extensions"})`, async () => {
		const box = sandbox({ fake: ["m1"] });
		if (host) box.env.YUNUSPI_EXTENSION_HOST = fixture;
		writeFileSync(join(box.agent, "settings.json"), JSON.stringify({ defaultProvider: "fake", defaultModel: "m1" }));
		const core = new Rpc(box, host ? [] : ["--no-extensions"]);
		for (let round = 0; round < 4; round++) {
			const from = core.lines.length;
			core.send({ id: `p${round}`, type: "prompt", message: "hi" });
			await core.next((line) => line.type === "agent_end", "agent_end", from);
			core.send({ id: `s${round}`, type: "get_state" });
			const state = await core.next((line) => line.id === `s${round}`, "get_state response");
			assert.equal(state.data.isStreaming, false, `round ${round}`);
			await core.next((line) => line.type === "agent_settled", "agent_settled", from);
		}
		await core.finish();
	});
}

test("a prompt that arrives while a run is in progress still asks for streamingBehavior", async () => {
	const box = sandbox({ fake: ["m1"] });
	writeFileSync(join(box.agent, "settings.json"), JSON.stringify({ defaultProvider: "fake", defaultModel: "m1" }));
	const core = new Rpc(box, ["--no-extensions"]);
	core.send({ id: "p1", type: "prompt", message: "hi" });
	core.send({ id: "p2", type: "prompt", message: "again" });
	const second = await core.next((line) => line.id === "p2" && line.type === "response", "second prompt response");
	assert.equal(second.success, false);
	assert.match(second.error, /already processing/);
	await core.next((line) => line.type === "agent_settled", "agent_settled");
	await core.finish();
});
