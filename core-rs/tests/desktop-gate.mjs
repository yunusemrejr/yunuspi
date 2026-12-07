// The stage 3 gate: the real desktop app completes a prompt with a tool call on
// yunuspi-core. Run by hand (`node core-rs/tests/desktop-gate.mjs [screenshot.png]`): it
// needs Electron and Xvfb, which CI does not have. Everything it touches is temporary,
// and the window opens on a private X display.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { electronSandboxArgs } from "../../desktop/launch.mjs";

const repo = fileURLToPath(new URL("../..", import.meta.url));
const electron = join(repo, "node_modules/electron/dist/electron");
const binary = join(process.env.CARGO_TARGET_DIR ?? join(repo, "core-rs/target"), "debug/yunuspi-core");
const screenshot = process.argv[2] ?? join(tmpdir(), "yunuspi-desktop-gate.png");
const PROMPT = "Read note.txt and tell me what it says.";
const NOTE = "The heron lands at noon.";
const REPLY = `The note says: ${NOTE}`;

assert.ok(existsSync(electron), "Electron is not installed");
execFileSync("cargo", ["build", "-j", "4", "--locked", "-p", "yunuspi-core"], { cwd: join(repo, "core-rs"), stdio: "inherit" });

const chunk = (delta, finish = null) =>
	`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", model: "m1", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
const server = createServer((request, response) => {
	let body = "";
	request.on("data", (data) => (body += data));
	request.on("end", () => {
		const last = JSON.parse(body).messages.at(-1);
		const answer =
			last.role === "tool"
				? chunk({ role: "assistant", content: last.content.includes(NOTE) ? REPLY : "The tool did not return the note." }) + chunk({}, "stop")
				: chunk({ role: "assistant", tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "read", arguments: JSON.stringify({ path: "note.txt" }) } }] }) + chunk({}, "tool_calls");
		response.writeHead(200, { "content-type": "text/event-stream" });
		const usage = { id: "c1", object: "chat.completion.chunk", model: "m1", choices: [], usage: { prompt_tokens: 120, completion_tokens: 12, total_tokens: 132 } };
		response.end(`${answer}data: ${JSON.stringify(usage)}\n\ndata: [DONE]\n\n`);
	});
});
await new Promise((done) => server.listen(0, "127.0.0.1", done));

const root = mkdtempSync(join(tmpdir(), "yp-gate-"));
const at = (name) => {
	const path = join(root, name);
	mkdirSync(path, { mode: 0o700 });
	return path;
};
const [home, agent, project, data, runtime] = ["home", "agent", "heron-project", "desktop-data", "runtime"].map(at);
writeFileSync(join(project, "note.txt"), `${NOTE}\n`);
const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
// The fake server accepts anything; this is not a credential.
const FAKE_SERVER_KEY = "not-a-real-key";
writeFileSync(join(agent, "models.json"), JSON.stringify({ providers: { fake: { baseUrl, api: "openai-completions", apiKey: FAKE_SERVER_KEY, models: [{ id: "m1" }] } } }), { mode: 0o600 });
writeFileSync(join(agent, "settings.json"), JSON.stringify({ defaultProvider: "fake", defaultModel: "m1" }));

// The app starts its core as `node <dist>/rpc-entry.js ...`; this stands in for node.
const used = join(root, "core-starts.log");
const shim = join(root, "node-shim");
const quote = (text) => `'${text.replaceAll("'", "'\\''")}'`;
writeFileSync(
	shim,
	`#!/bin/sh
case "$1" in
*/rpc-entry.js) shift; echo "$*" >> ${quote(used)}; exec ${quote(binary)} --mode rpc --no-extensions "$@" ;;
*) exec ${quote(process.execPath)} "$@" ;;
esac
`,
);
chmodSync(shim, 0o700);

const children = [];
const run = (command, args, options) => {
	const child = spawn(command, args, { detached: true, ...options });
	children.push(child);
	return child;
};
const until = async (what, probe, ms = 30_000) => {
	const end = Date.now() + ms;
	for (;;) {
		const found = await probe();
		if (found) return found;
		if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
		await new Promise((done) => setTimeout(done, 150));
	}
};

let log = "";
try {
	const xvfb = run("Xvfb", ["-displayfd", "3", "-screen", "0", "1280x860x24", "-nolisten", "tcp"], { stdio: ["ignore", "ignore", "ignore", "pipe"] });
	let display = "";
	xvfb.stdio[3].on("data", (text) => (display += text));
	await until("Xvfb", () => display.endsWith("\n"));

	const app = run(electron, [...electronSandboxArgs(electron), join(repo, "desktop/main.mjs"), "--ozone-platform=x11", "--disable-gpu", "--remote-debugging-port=0"], {
		cwd: project,
		stdio: ["ignore", "pipe", "pipe"],
		// Built from nothing: no Wayland socket, session bus or home of the real user.
		env: {
			PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
			SHELL: "/bin/sh",
			LANG: "C.UTF-8",
			HOME: home,
			XDG_CONFIG_HOME: join(home, ".config"),
			XDG_CACHE_HOME: join(home, ".cache"),
			XDG_DATA_HOME: join(home, ".local/share"),
			XDG_RUNTIME_DIR: runtime,
			XDG_SESSION_TYPE: "x11",
			DISPLAY: `:${display.trim()}`,
			PI_CODING_AGENT_DIR: agent,
			PI_OFFLINE: "1",
			YUNUSPI_DESKTOP_E2E: "1",
			YUNUSPI_DESKTOP_DATA: data,
			YUNUSPI_NODE_BINARY: shim,
			YUNUSPI_OPEN_PROJECT: project,
			YUNUSPI_INITIAL_PROMPT: PROMPT,
		},
	});
	app.stdout.on("data", (text) => (log += text));
	app.stderr.on("data", (text) => (log += text));

	const port = await until("the app", () => /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/.exec(log)?.[1]);
	const target = await until("the window", async () => (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find((t) => t.type === "page" && t.url.startsWith("file:")));
	const socket = new WebSocket(target.webSocketDebuggerUrl);
	await new Promise((done, fail) => {
		socket.onopen = done;
		socket.onerror = () => fail(new Error("DevTools connection failed"));
	});
	const waiting = new Map();
	let next = 0;
	socket.onmessage = ({ data: text }) => {
		const message = JSON.parse(text);
		waiting.get(message.id)?.(message);
	};
	const devtools = (method, params = {}) =>
		new Promise((done) => {
			waiting.set(++next, done);
			socket.send(JSON.stringify({ id: next, method, params }));
		});
	const page = async (expression) => (await devtools("Runtime.evaluate", { expression, returnByValue: true })).result?.result?.value;
	const shoot = async () => {
		const { result } = await devtools("Page.captureScreenshot", { format: "png" });
		writeFileSync(screenshot, Buffer.from(result.data, "base64"));
	};

	try {
		await until("the drafted prompt", () => page(`document.querySelector("#prompt")?.value === ${JSON.stringify(PROMPT)} && !document.querySelector("#send").disabled`));
		await page(`document.querySelector("#send").click()`);
		await until("the reply", () => page(`document.body.innerText.includes(${JSON.stringify(REPLY)})`));
		await until("the finished turn", () => page(`document.querySelector("#stop").hidden`));
		// Counters and cost are asked for after the turn.
		await new Promise((done) => setTimeout(done, 1500));
		const text = await page("document.body.innerText");
		assert.ok(text.includes(PROMPT), "the prompt is shown");
		assert.ok(/note\.txt/.test(text), "the tool call is shown");
		assert.ok(/[1-9][\d.,k]* tokens/.test(text), "the session counters come from the core");
	} finally {
		await shoot();
	}

	assert.match(readFileSync(used, "utf8"), /--session-id .* --session-dir /, "the app started yunuspi-core for the session");
	const files = readdirSync(data, { recursive: true }).filter((name) => name.endsWith(".jsonl"));
	const saved = files.map((name) => readFileSync(join(data, name), "utf8")).join("");
	assert.ok(saved.includes('"role":"toolResult"') && saved.includes(REPLY), "the session file holds the tool call and the reply");
	console.log(`PASS: the desktop app completed a prompt with a read call on yunuspi-core; screenshot ${screenshot}`);
} catch (error) {
	console.error(log.split("\n").slice(-30).join("\n"));
	const diagnostics = join(data, "diagnostics.log");
	if (existsSync(diagnostics)) console.error(readFileSync(diagnostics, "utf8").slice(-3000));
	console.error(existsSync(used) ? `core starts:\n${readFileSync(used, "utf8")}` : "yunuspi-core was never started");
	console.error(`FAIL: ${error.message}`);
	process.exitCode = 1;
} finally {
	// Each child leads its own process group, so the app's helpers go with it.
	for (const child of children.reverse()) {
		try {
			process.kill(-child.pid, "SIGTERM");
		} catch {
			// already gone
		}
	}
	await new Promise((done) => setTimeout(done, 1500));
	for (const child of children) {
		try {
			process.kill(-child.pid, "SIGKILL");
		} catch {
			// already gone
		}
	}
	server.closeAllConnections();
	server.close();
	rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}
