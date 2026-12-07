// The RPC `bash` and `abort_bash` commands of `yunuspi-core`: a command the user runs, streamed as
// `bash_execution_update`, saved as a `bashExecution` message, offered to extensions as `user_bash` first.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

const workspace = fileURLToPath(new URL("..", import.meta.url));
const rustCli = join(process.env.CARGO_TARGET_DIR ?? join(workspace, "target"), "debug", "yunuspi-core");
const realHost = join(workspace, "host/extension-host.mjs");
const root = mkdtempSync(join(tmpdir(), "yp-core-bash-"));

before(() => {
	execFileSync("cargo", ["build", "-j", "4", "--locked", "-p", "yunuspi-core"], { cwd: workspace, stdio: "inherit" });
});
after(() => rmSync(root, { recursive: true, force: true }));

/** An RPC core the test talks to line by line. */
function start(env = {}, args = []) {
	const dir = mkdtempSync(join(root, "run-"));
	const agent = join(dir, "agent");
	const cwd = join(dir, "work");
	mkdirSync(agent);
	mkdirSync(cwd);
	writeFileSync(join(agent, "models.json"), JSON.stringify({ providers: { fake: { baseUrl: "http://127.0.0.1:9/v1", api: "openai-completions", apiKey: "sk-test", models: [{ id: "m1" }] } } }), { mode: 0o600 });
	writeFileSync(join(agent, "settings.json"), JSON.stringify({ defaultProvider: "fake", defaultModel: "m1" }));
	const child = spawn(rustCli, ["--mode", "rpc", "--no-session", ...args], {
		cwd,
		env: { PATH: process.env.PATH, HOME: dir, PI_CODING_AGENT_DIR: agent, PI_OFFLINE: "1", PI_WORKING_NOTES: "off", ...env },
	});
	const lines = [];
	let stderr = "";
	let buffered = "";
	const waiters = [];
	child.stderr.on("data", (data) => (stderr += data));
	child.stdout.setEncoding("utf8");
	child.stdout.on("data", (chunk) => {
		buffered += chunk;
		for (let at = buffered.indexOf("\n"); at >= 0; at = buffered.indexOf("\n")) {
			const line = buffered.slice(0, at);
			buffered = buffered.slice(at + 1);
			if (line.startsWith("{")) lines.push(JSON.parse(line));
		}
		for (const waiter of [...waiters]) waiter();
	});
	const wait = (match, ms = 20000) =>
		new Promise((done, fail) => {
			const timer = setTimeout(() => fail(new Error(`no reply; stderr: ${stderr}; lines: ${JSON.stringify(lines).slice(-600)}`)), ms);
			const check = () => {
				const hit = lines.find(match);
				if (!hit) return;
				clearTimeout(timer);
				waiters.splice(waiters.indexOf(check), 1);
				done(hit);
			};
			waiters.push(check);
			check();
		});
	const call = (command) => {
		child.stdin.write(`${JSON.stringify(command)}\n`);
		return wait((line) => line.type === "response" && line.id === command.id);
	};
	const stop = () => {
		child.stdin.end();
		child.kill("SIGTERM");
	};
	return { dir, cwd, lines, wait, call, stop };
}

test("bash runs a command, streams its output, saves the outcome and keeps the exit code", async () => {
	const core = start({}, ["--no-extensions"]);
	try {
		const reply = await core.call({ id: "b1", type: "bash", command: "echo out; echo err >&2; exit 3" });
		assert.equal(reply.success, true, JSON.stringify(reply));
		assert.equal(reply.data.exitCode, 3);
		assert.equal(reply.data.cancelled, false);
		assert.equal(reply.data.truncated, false);
		assert.deepEqual([...reply.data.output.split("\n")].filter(Boolean).sort(), ["err", "out"]);
		const streamed = core.lines.filter((line) => line.type === "bash_execution_update" && line.id === "b1").map((line) => line.delta).join("");
		assert.equal(streamed, reply.data.output);
		const messages = (await core.call({ id: "m1", type: "get_messages" })).data.messages;
		const saved = messages.find((message) => message.role === "bashExecution");
		assert.equal(saved.command, "echo out; echo err >&2; exit 3");
		assert.equal(saved.exitCode, 3);
		assert.equal(saved.excludeFromContext, false);
	} finally {
		core.stop();
	}
});

test("abort_bash cancels a running command", async () => {
	const core = start({}, ["--no-extensions"]);
	try {
		const running = core.call({ id: "b2", type: "bash", command: "echo started; sleep 30", excludeFromContext: true });
		await core.wait((line) => line.type === "bash_execution_update" && line.id === "b2");
		const began = Date.now();
		assert.equal((await core.call({ id: "a1", type: "abort_bash" })).success, true);
		const reply = await running;
		assert.equal(reply.success, true);
		assert.equal(reply.data.cancelled, true);
		assert.equal(reply.data.exitCode, undefined);
		assert.ok(Date.now() - began < 10000);
		const saved = (await core.call({ id: "m3", type: "get_messages" })).data.messages.find((message) => message.role === "bashExecution");
		assert.equal(saved.excludeFromContext, true);
	} finally {
		core.stop();
	}
});

test("a user_bash handler of an extension answers first and the command does not run", async () => {
	const dir = mkdtempSync(join(root, "ext-"));
	const marker = join(dir, "ran");
	const extension = join(dir, "own-bash.mjs");
	writeFileSync(
		extension,
		`export default function (pi) {
	pi.on("user_bash", (event) => ({ result: { output: "handled: " + event.command, exitCode: 0, cancelled: false, truncated: false } }));
}
`,
	);
	const core = start({ YUNUSPI_EXTENSION_HOST: realHost }, ["-e", extension]);
	try {
		const reply = await core.call({ id: "b3", type: "bash", command: `touch ${marker}` });
		assert.equal(reply.success, true, JSON.stringify(reply));
		assert.deepEqual(reply.data, { output: `handled: touch ${marker}`, exitCode: 0, cancelled: false, truncated: false });
		assert.equal(existsSync(marker), false);
		assert.equal(core.lines.some((line) => line.type === "bash_execution_update"), false);
		const saved = (await core.call({ id: "m2", type: "get_messages" })).data.messages.find((message) => message.role === "bashExecution");
		assert.equal(saved.output, `handled: touch ${marker}`);
	} finally {
		core.stop();
	}
});

test("bash without a command is an error", async () => {
	const core = start({}, ["--no-extensions"]);
	try {
		const reply = await core.call({ id: "b4", type: "bash" });
		assert.equal(reply.success, false);
		assert.match(reply.error, /command/);
	} finally {
		core.stop();
	}
});
