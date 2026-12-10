// The RPC front end relaying what extensions show and list: dialogs, notices, `extension_error` and
// `get_commands`, first against the stand-in host (tests/fixtures/hello-host.mjs), then against the real host.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

const workspace = fileURLToPath(new URL("..", import.meta.url));
const rustCli = join(process.env.CARGO_TARGET_DIR ?? join(workspace, "target"), "debug", "yunuspi-core");
const fixture = join(workspace, "tests/fixtures/hello-host.mjs");
const root = mkdtempSync(join(tmpdir(), "yp-core-host-rpc-"));

before(() => {
	execFileSync("cargo", ["build", "-j", "4", "--locked", "-p", "yunuspi-core"], { cwd: workspace, stdio: "inherit" });
});
after(() => rmSync(root, { recursive: true, force: true }));

function sandbox() {
	const dir = mkdtempSync(join(root, "run-"));
	const agent = join(dir, "agent");
	const cwd = join(dir, "work");
	mkdirSync(agent);
	mkdirSync(cwd);
	writeFileSync(join(agent, "models.json"), JSON.stringify({ providers: { fake: { baseUrl: "http://127.0.0.1:9/v1", api: "openai-completions", apiKey: "sk-test", models: [{ id: "m1", reasoning: true }] } } }), { mode: 0o600 });
	writeFileSync(join(agent, "settings.json"), JSON.stringify({ defaultProvider: "fake", defaultModel: "m1" }));
	return { dir, agent, cwd, log: join(dir, "host.log") };
}

/** An RPC core the test talks to line by line. */
class Core {
	constructor(box, env, args = []) {
		this.box = box;
		this.lines = [];
		this.stderr = "";
		this.waiters = [];
		this.child = spawn(rustCli, ["--mode", "rpc", "--no-session", ...args], {
			cwd: box.cwd,
			env: { PATH: process.env.PATH, HOME: box.dir, PI_CODING_AGENT_DIR: box.agent, PI_OFFLINE: "1", PI_WORKING_NOTES: "off", HELLO_HOST_LOG: box.log, ...env },
		});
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
			this.waiters = this.waiters.filter((waiter) => !waiter());
		});
		this.exited = new Promise((done) => this.child.on("close", done));
	}

	send(command) {
		this.child.stdin.write(`${JSON.stringify(command)}\n`);
	}

	/** The first output line (new or already there) that `match` accepts. */
	next(match, what, timeout = 20_000) {
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => this.child.kill() || reject(new Error(`no ${what}; got ${JSON.stringify(this.lines)}; stderr ${this.stderr}`)), timeout);
			const check = () => {
				const found = this.lines.find(match);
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

const hostLog = (box) => readFileSync(box.log, "utf8").trim().split("\n").map((line) => JSON.parse(line));
const scripted = (box, script, env = {}) => {
	const file = join(box.dir, "host-script.json");
	writeFileSync(file, JSON.stringify(script));
	return new Core(box, { YUNUSPI_EXTENSION_HOST: fixture, HELLO_HOST_SCRIPT: file, ...env });
};
const request = (id, method, extra = {}) => ({ type: "extension_ui_request", id, method, ...extra });

test("a select dialog goes out as extension_ui_request and the client's response returns to the host", async () => {
	const box = sandbox();
	const select = request("u2", "select", { title: "Pick", options: ["a", "b"] });
	const core = scripted(box, {
		$input: { answer: { action: "handled" } },
		$send: { input: [{ m: "ui", p: request("u1", "notify", { message: "hi", notifyType: "info" }) }, { m: "ui", p: select }] },
	});
	core.send({ id: "p1", type: "prompt", message: "go" });
	const notice = await core.next((line) => line.id === "u1", "notify request");
	assert.deepEqual(notice, request("u1", "notify", { message: "hi", notifyType: "info" }));
	assert.deepEqual(await core.next((line) => line.id === "u2", "select request"), select);
	// The notify was answered at once, so the select came out; the prompt waits for the dialog.
	assert.equal(core.lines.some((line) => line.type === "response" && line.command === "prompt"), false);
	core.send({ type: "extension_ui_response", id: "u2", value: "b" });
	await core.next((line) => line.type === "response" && line.command === "prompt", "prompt response");
	await core.finish();
	const answers = hostLog(box).filter((event) => event.t === "res" && event.m === "ui");
	assert.deepEqual(answers.map((answer) => answer.ok), [true, true]);
	assert.deepEqual(answers[0].v, {});
	assert.equal(answers[1].v.id, "u2");
	assert.equal(answers[1].v.value, "b");
});

test("ui_closed becomes extension_ui_closed only for the desktop app", async () => {
	for (const desktop of [true, false]) {
		const box = sandbox();
		const core = scripted(
			box,
			{
				$input: { answer: { action: "handled" } },
				$send: { input: [{ n: "ui_closed", p: { uiId: "u9" } }, { m: "ui", p: request("u8", "confirm", { title: "Sure?", message: "m" }) }] },
			},
			desktop ? { PI_DESKTOP_SESSION: "1" } : {},
		);
		core.send({ id: "p1", type: "prompt", message: "go", ...(desktop ? { desktopInputId: "11111111-2222-3333-4444-555555555555" } : {}) });
		await core.next((line) => line.id === "u8", "confirm request");
		core.send({ type: "extension_ui_response", id: "u8", confirmed: true });
		await core.next((line) => line.type === "response" && line.command === "prompt", "prompt response");
		await core.finish();
		const closed = core.lines.filter((line) => line.type === "extension_ui_closed");
		assert.deepEqual(closed, desktop ? [{ type: "extension_ui_closed", id: "u9" }] : [], `desktop=${desktop}`);
	}
});

test("extension_error from the host reaches RPC output", async () => {
	const box = sandbox();
	const core = scripted(box, { $input: { answer: { action: "handled" } }, $send: { input: [{ n: "extension_error", p: { extensionPath: "/x/ext.js", event: "tool_call", error: "boom" } }] } });
	core.send({ id: "p1", type: "prompt", message: "go" });
	const error = await core.next((line) => line.type === "extension_error", "extension_error");
	assert.deepEqual(error, { type: "extension_error", extensionPath: "/x/ext.js", event: "tool_call", error: "boom" });
	await core.finish();
});

test("extension_error in print mode is one line on standard error", async () => {
	const box = sandbox();
	const file = join(box.dir, "host-script.json");
	writeFileSync(file, JSON.stringify({ $input: { answer: { action: "handled" } }, $send: { input: [{ n: "extension_error", p: { extensionPath: "/x/ext.js", event: "input", error: "boom" } }] } }));
	const child = spawn(rustCli, ["-p", "--no-session", "hello"], { cwd: box.cwd, env: { PATH: process.env.PATH, HOME: box.dir, PI_CODING_AGENT_DIR: box.agent, PI_OFFLINE: "1", YUNUSPI_EXTENSION_HOST: fixture, HELLO_HOST_SCRIPT: file, HELLO_HOST_LOG: box.log } });
	let stderr = "";
	child.stderr.on("data", (data) => (stderr += data));
	await new Promise((done) => child.on("close", done));
	assert.match(stderr, /^Extension error \(\/x\/ext\.js\): boom$/m);
});

test("get_commands returns the host's list, and an empty one without a host", async () => {
	const list = { commands: [{ name: "pick", description: "Pick", source: "extension", sourceInfo: { path: "/x/ext.js" } }, { name: "skill:review", description: "Review", source: "skill", sourceInfo: { path: "/s/SKILL.md" } }] };
	const box = sandbox();
	const core = scripted(box, { $commands: list });
	core.send({ id: "c1", type: "get_commands" });
	const answer = await core.next((line) => line.id === "c1", "get_commands response");
	assert.deepEqual(answer, { type: "response", command: "get_commands", id: "c1", success: true, data: list });
	await core.finish();

	const bare = new Core(sandbox(), {}, ["--no-extensions"]);
	bare.send({ id: "c2", type: "get_commands" });
	assert.deepEqual((await bare.next((line) => line.id === "c2", "response")).data, { commands: [] });
	await bare.finish();
});

test("the real host: an extension command opens a dialog, the client answers it, the command finishes", async () => {
	const box = sandbox();
	mkdirSync(join(box.agent, "extensions"));
	mkdirSync(join(box.agent, "skills", "review"), { recursive: true });
	writeFileSync(join(box.agent, "skills", "review", "SKILL.md"), "---\nname: review\ndescription: Review a change\n---\nLook at the diff.\n");
	writeFileSync(join(box.agent, "extensions", "pick.js"), `export default function (pi) {
  pi.registerCommand("pick", { description: "Pick one", handler: async (_args, ctx) => {
    const value = await ctx.ui.select("Which?", ["red", "green"]);
    ctx.ui.notify("picked " + value, "info");
  } });
}
`);
	const core = new Core(box, {});
	try {
		core.send({ id: "c1", type: "get_commands" });
		const commands = (await core.next((line) => line.id === "c1", "get_commands response", 60_000)).data.commands;
		assert.ok(commands.some((command) => command.source === "extension" && command.name === "pick" && command.description === "Pick one"), JSON.stringify(commands.map((c) => [c.source, c.name])));
		assert.ok(commands.some((command) => command.source === "skill" && command.name === "skill:review"), JSON.stringify(commands.map((c) => [c.source, c.name])));
		core.send({ id: "p1", type: "prompt", message: "/pick" });
		const dialog = await core.next((line) => line.type === "extension_ui_request" && line.method === "select", "select request");
		assert.deepEqual([dialog.title, dialog.options], ["Which?", ["red", "green"]]);
		core.send({ type: "extension_ui_response", id: dialog.id, value: "green" });
		const notice = await core.next((line) => line.type === "extension_ui_request" && line.method === "notify", "notify request");
		assert.equal(notice.message, "picked green");
		await core.next((line) => line.type === "response" && line.command === "prompt", "prompt response");
	} finally {
		await core.finish();
	}
});

test("the real host: a session_before_switch handler may ask the person, whose answer arrives while new_session waits", async () => {
	const box = sandbox();
	mkdirSync(join(box.agent, "extensions"));
	writeFileSync(join(box.agent, "extensions", "leave.js"), `export default function (pi) {
  pi.on("session_before_switch", async (_event, ctx) => {
    const leave = await ctx.ui.confirm("Leave this session?", "Unsaved notes stay here.");
    return leave ? undefined : { cancel: true };
  });
}
`);
	const core = new Core(box, {});
	try {
		for (const [id, leave] of [["n1", true], ["n2", false]]) {
			core.send({ id, type: "new_session" });
			const dialog = await core.next((line) => line.type === "extension_ui_request" && line.method === "confirm" && line.title === "Leave this session?" && !line.answered, "confirm request", 60_000);
			dialog.answered = true;
			core.send({ type: "extension_ui_response", id: dialog.id, confirmed: leave });
			const response = await core.next((line) => line.type === "response" && line.id === id, "new_session response");
			assert.equal(response.success, true, response.error);
			assert.equal(response.data.cancelled, !leave);
		}
	} finally {
		await core.finish();
	}
});

const leaveExtension = (box, body) => {
	mkdirSync(join(box.agent, "extensions"));
	writeFileSync(join(box.agent, "extensions", "leave.js"), `export default function (pi) {
  pi.on("session_before_switch", async (_event, ctx) => {
${body}
  });
}
`);
};
const confirmLeave = `    const leave = await ctx.ui.confirm("Leave this session?", "Unsaved notes stay here.");
    return leave ? undefined : { cancel: true };`;
const leaveDialog = (core, seen) => core.next((line) => line.type === "extension_ui_request" && line.method === "confirm" && !seen.has(line.id), "confirm request", 60_000);
const withinSeconds = (seconds, promise, what) => Promise.race([promise, new Promise((_, fail) => setTimeout(() => fail(new Error(`${what} took over ${seconds} s`)), seconds * 1000))]);

test("the real host: new_session commands sent together are checked one after the other", async () => {
	const box = sandbox();
	leaveExtension(box, confirmLeave);
	const core = new Core(box, {});
	try {
		core.send({ id: "n1", type: "new_session" });
		core.send({ id: "n2", type: "new_session" });
		const first = await leaveDialog(core, new Set());
		core.send({ type: "extension_ui_response", id: first.id, confirmed: true });
		const done = await core.next((line) => line.type === "response" && line.id === "n1", "first response");
		const second = await leaveDialog(core, new Set([first.id]));
		core.send({ type: "extension_ui_response", id: second.id, confirmed: true });
		const last = await core.next((line) => line.type === "response" && line.id === "n2", "second response");
		assert.deepEqual([done.success, done.data.cancelled, last.success, last.data.cancelled], [true, false, true, false]);
		assert.ok(core.lines.indexOf(done) < core.lines.indexOf(second), "the second check starts once the first command is answered");
	} finally {
		await core.finish();
	}
});

test("the real host: a dialog left open when the input ends is dismissed and the core exits", async () => {
	const box = sandbox();
	leaveExtension(box, confirmLeave);
	const core = new Core(box, {});
	core.send({ id: "n1", type: "new_session" });
	await leaveDialog(core, new Set());
	core.child.stdin.end();
	await withinSeconds(20, core.exited, "the exit");
	const response = core.lines.find((line) => line.type === "response" && line.id === "n1");
	assert.deepEqual([response?.success, response?.data?.cancelled], [true, true], JSON.stringify(response));
});

test("the real host: a check that never answers is dropped a few seconds after the input ends", async () => {
	const box = sandbox();
	leaveExtension(box, "    await new Promise(() => {});");
	const core = new Core(box, {});
	core.send({ id: "n1", type: "new_session" });
	core.send({ id: "n2", type: "new_session" });
	core.child.stdin.end();
	const started = Date.now();
	await withinSeconds(30, core.exited, "the exit");
	assert.ok(Date.now() - started >= 4_000, "the check was given its time");
	for (const id of ["n1", "n2"]) {
		const response = core.lines.find((line) => line.type === "response" && line.id === id);
		assert.deepEqual([response?.success, /input ended/.test(response?.error ?? "")], [false, true], JSON.stringify(response));
	}
	assert.match(core.stderr, /2 new_session command\(s\) waited for the extensions; dropped/);
});
