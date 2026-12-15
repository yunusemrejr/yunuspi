// What the real core tells a model that would overwrite a change it has not seen, or that calls a tool it does not have.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

const workspace = fileURLToPath(new URL("..", import.meta.url));
const rustCli = join(process.env.CARGO_TARGET_DIR ?? join(workspace, "target"), "debug", "yunuspi-core");
const root = mkdtempSync(join(tmpdir(), "yp-guards-"));

let steps; // each step answers the calls of one reply: [tool name, arguments], or a list of those
let requests;
const server = createServer((req, res) => {
	let body = "";
	req.on("data", (data) => (body += data));
	req.on("end", () => {
		requests.push(JSON.parse(body));
		const called = steps[requests.length - 1]?.();
		const calls = called && (Array.isArray(called[0]) ? called : [called]);
		const delta = calls
			? { role: "assistant", tool_calls: calls.map(([name, args], index) => ({ index, id: `call_${requests.length}_${index}`, type: "function", function: { name, arguments: JSON.stringify(args) } })) }
			: { role: "assistant", content: "done" };
		const chunk = (choices, extra) => `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", model: "m1", choices, ...extra })}\n\n`;
		res.writeHead(200, { "content-type": "text/event-stream" });
		res.end(
			chunk([{ index: 0, delta, finish_reason: null }]) +
				chunk([{ index: 0, delta: {}, finish_reason: called ? "tool_calls" : "stop" }]) +
				chunk([], { usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 } }) +
				"data: [DONE]\n\n",
		);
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

/** Runs the scripted calls; answers the text of each tool result, in order. */
async function play(script) {
	const dir = mkdtempSync(join(root, "run-"));
	const agent = join(dir, "agent");
	const cwd = join(dir, "work");
	mkdirSync(agent);
	mkdirSync(cwd);
	const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
	writeFileSync(join(agent, "models.json"), JSON.stringify({ providers: { fake: { baseUrl, api: "openai-completions", apiKey: "sk-test", models: [{ id: "m1" }] } } }), { mode: 0o600 });
	writeFileSync(join(agent, "settings.json"), JSON.stringify({ defaultProvider: "fake", defaultModel: "m1" }));
	steps = script(join(cwd, "plan.md"));
	requests = [];
	const child = spawn(rustCli, ["--no-extensions", "--no-session", "-p", "go"], {
		cwd,
		env: { PATH: process.env.PATH, HOME: dir, PI_CODING_AGENT_DIR: agent, PI_OFFLINE: "1" },
		stdio: ["ignore", "ignore", "pipe"],
	});
	let stderr = "";
	child.stderr.on("data", (data) => (stderr += data));
	assert.equal(await new Promise((done) => child.on("close", done)), 0, stderr);
	assert.equal(requests.length, steps.length + 1, stderr);
	const told = requests.at(-1).messages.filter((message) => message.role === "tool").map((message) => String(message.content));
	return { told, file: () => readFileSync(join(cwd, "plan.md"), "utf8") };
}

const write = (content) => ["write", { path: "plan.md", content }];

test("a change made by someone else survives the model's next write, and the model is shown it", async () => {
	const { told, file } = await play((plan) => [
		() => write("step one\n"),
		() => {
			writeFileSync(plan, "step one\nadded by another session\n");
			return write("step one\nstep two\n");
		},
		() => write("step one\nadded by another session\nstep two\n"),
	]);
	assert.match(told[1], /^Write refused: plan\.md changed on disk/);
	assert.match(told[1], /\+added by another session/);
	assert.doesNotMatch(told[2], /refused/);
	assert.equal(file(), "step one\nadded by another session\nstep two\n");
});

test("two stale writes in one reply cannot use the first refusal to get the second through", async () => {
	const { told, file } = await play((plan) => [
		() => write("draft\n"),
		() => {
			writeFileSync(plan, "draft\nfrom another session\n");
			return [write("final\n"), write("final\n"), ["read", { path: "plan.md" }], write("final\n")];
		},
		() => write("final\nfrom another session\n"),
	]);
	for (const at of [1, 2, 4]) assert.match(told[at], /^Write refused/, `result ${at}`);
	assert.doesNotMatch(told[5], /refused/);
	assert.equal(file(), "final\nfrom another session\n");
});

test("a change that lands while the model's own command runs is shown, not taken for the command's", async () => {
	const { told, file } = await play((plan) => [
		() => write("draft\n"),
		() => {
			// A script and not a one-liner: no shell agrees with another on quoting.
			writeFileSync(join(dirname(plan), "late.mjs"), 'import { writeFileSync } from "node:fs";\nwriteFileSync("plan.md", "draft\\nfrom elsewhere\\n");\n');
			return ["bash", { command: "node late.mjs" }];
		},
		() => write("final\n"),
		() => write("final\nfrom elsewhere\n"),
	]);
	assert.match(told[2], /\+from elsewhere/);
	assert.doesNotMatch(told[3], /refused/);
	assert.equal(file(), "final\nfrom elsewhere\n");
});

test("a tool that does not exist is answered with the ones that do", async () => {
	const { told } = await play(() => [() => ["read_file", { path: "plan.md" }], () => ["calendar_create", {}]]);
	assert.equal(told[0], "Tool read_file not found. Closest tools you can call: read.");
	assert.equal(told[1], "Tool calendar_create not found");
});
