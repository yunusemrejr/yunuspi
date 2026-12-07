// `yunuspi-core` starting and stopping its extension host, against a stand-in host that logs
// what it is sent (tests/fixtures/hello-host.mjs).
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

const workspace = fileURLToPath(new URL("..", import.meta.url));
const rustCli = join(process.env.CARGO_TARGET_DIR ?? join(workspace, "target"), "debug", "yunuspi-core");
const fixture = join(workspace, "tests/fixtures/hello-host.mjs");
const root = mkdtempSync(join(tmpdir(), "yp-core-host-"));

before(() => execFileSync("cargo", ["build", "-j", "4", "--locked", "-p", "yunuspi-core"], { cwd: workspace, stdio: "inherit" }));
after(() => rmSync(root, { recursive: true, force: true }));

/** Runs an rpc core with no commands and closes its input; returns the result and the host's log. */
function run(args, env = {}) {
	const dir = mkdtempSync(join(root, "run-"));
	const agent = join(dir, "agent");
	const cwd = join(dir, "work");
	mkdirSync(agent);
	mkdirSync(cwd);
	writeFileSync(join(agent, "models.json"), JSON.stringify({ providers: { fake: { baseUrl: "http://127.0.0.1:9/v1", api: "openai-completions", apiKey: "sk-test", models: [{ id: "m1" }] } } }), { mode: 0o600 });
	writeFileSync(join(agent, "settings.json"), JSON.stringify({ defaultProvider: "fake", defaultModel: "m1" }));
	const log = join(dir, "host.log");
	const result = spawnSync(rustCli, ["--mode", "rpc", ...args], {
		cwd,
		input: "",
		encoding: "utf8",
		timeout: 30_000,
		env: { PATH: process.env.PATH, HOME: dir, PI_CODING_AGENT_DIR: agent, PI_OFFLINE: "1", YUNUSPI_EXTENSION_HOST: fixture, HELLO_HOST_LOG: log, ...env },
	});
	let frames = [];
	try {
		frames = readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line));
	} catch {}
	return { ...result, frames, cwd, agent };
}

test("starts the host, says hello, then shutdown on exit", () => {
	const result = run([]);
	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(result.frames.map((frame) => frame.m), ["hello", "shutdown"]);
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
	assert.deepEqual(result.frames[1].p, { reason: "quit" });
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
	assert.deepEqual(result.frames.map((frame) => frame.m), ["hello", "shutdown"]);
});
