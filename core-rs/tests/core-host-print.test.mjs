// A print-mode run through the real Rust core and the real extension host: what the model is sent and
// what the caller gets back. Two defects found in live trials on 2026-12-13 are pinned here.
// 1. `--append-system-prompt`: every sub-agent is launched with one; the core handed the host a single
//    text where the resource loader takes a list, and each child died at start with
//    "appendSources.map is not a function".
// 2. Text mode printed nothing when an extension added a notice after the answer (an effort change, a
//    gate note): it printed the last message only if that was the assistant's.
// A fake OpenAI server plays the model. All content is synthetic.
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
const realHost = join(workspace, "host/extension-host.mjs");
const root = mkdtempSync(join(tmpdir(), "yp-core-append-"));

const chunk = (delta, finish = null) => `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", model: "m1", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
const reply = chunk({ role: "assistant", content: "done" }) + chunk({}, "stop")
	+ `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", model: "m1", choices: [], usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 } })}\n\ndata: [DONE]\n\n`;
let requests = [];
const server = createServer((req, res) => {
	let body = "";
	req.on("data", (part) => (body += part));
	req.on("end", () => {
		requests.push(JSON.parse(body));
		res.writeHead(200, { "content-type": "text/event-stream" });
		res.end(requests.length === 1 ? reply : reply.replace('"done"', '"Verified: done with tests"'));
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

/** One print-mode run: the system text the model was sent, and what the run printed. */
async function run(flags, prepare = () => {}, command, expectedRequests = 1) {
	requests = [];
	const dir = mkdtempSync(join(root, "run-"));
	const agent = join(dir, "agent");
	const cwd = join(dir, "work");
	mkdirSync(agent);
	mkdirSync(cwd);
	writeFileSync(join(agent, "models.json"), JSON.stringify({ providers: { fake: { baseUrl: `${origin}/v1`, api: "openai-completions", apiKey: "sk-test", models: [{ id: "m1" }] } } }), { mode: 0o600 });
	writeFileSync(join(agent, "settings.json"), JSON.stringify({ defaultProvider: "fake", defaultModel: "m1" }));
	const args = flags({ dir, agent, cwd });
	prepare({ dir, agent, cwd });
	const invocation = command ? [...args, command] : ["--no-session", ...args, "Say done."];
	const child = spawn(rustCli, invocation, {
		cwd,
		stdio: ["ignore", "pipe", "pipe"],
		// A run that never settles is ended here, so it fails this test and leaves no process behind.
		timeout: 60_000,
		killSignal: "SIGKILL",
		env: { PATH: process.env.PATH, HOME: dir, PI_CODING_AGENT_DIR: agent, PI_OFFLINE: "1", PI_WORKING_NOTES: "off", YUNUSPI_EXTENSION_HOST: realHost },
	});
	let stderr = "";
	let stdout = "";
	child.stderr.on("data", (data) => (stderr += data));
	child.stdout.on("data", (data) => (stdout += data));
	const status = await new Promise((done) => child.on("close", done));
	assert.equal(status, 0, `exit ${status} after ${requests.length} request(s)\n${stderr}`);
	if (command) {
		assert.equal(requests.length, 0, stderr);
		return { stdout };
	}
	assert.equal(requests.length, expectedRequests, stderr);
	const system = requests[0].messages.filter((message) => message.role === "system" || message.role === "developer")
		.map((message) => (typeof message.content === "string" ? message.content : JSON.stringify(message.content))).join("\n");
	return { system, stdout };
}
const systemTextOf = async (flags, prepare) => (await run((paths) => ["--mode", "json", ...flags(paths)], prepare)).system;

test("one appended prompt reaches the model, as a sub-agent launch passes it", async () => {
	assert.match(await systemTextOf(() => ["--append-system-prompt", "MARKER-ALPHA appended brief"]), /MARKER-ALPHA appended brief/);
});

test("repeated flags all arrive, a file is read, and order is kept", async () => {
	const text = await systemTextOf(
		({ dir }) => ["--append-system-prompt", "MARKER-ONE", "--append-system-prompt", join(dir, "brief.md")],
		({ dir }) => writeFileSync(join(dir, "brief.md"), "MARKER-TWO from a file\n"),
	);
	const [one, two] = [text.indexOf("MARKER-ONE"), text.indexOf("MARKER-TWO from a file")];
	assert.ok(one >= 0 && two > one, `first at ${one}, second at ${two} of ${text.length}: ${text.slice(Math.max(0, one - 80), one + 200)}`);
});

test("with no flag the agent directory's APPEND_SYSTEM.md is still found", async () => {
	const text = await systemTextOf(() => [], ({ agent }) => writeFileSync(join(agent, "APPEND_SYSTEM.md"), "MARKER-DISCOVERED\n"));
	assert.match(text, /MARKER-DISCOVERED/);
});

test("text mode prints the answer although an extension added a notice after it", async () => {
	const { stdout } = await run(
		({ dir }) => ["-p", "--mode", "text", "-e", join(dir, "notice.ts")],
		({ dir }) => writeFileSync(join(dir, "notice.ts"), `export default function (pi) {
	pi.on("agent_end", () => { pi.sendMessage({ customType: "fixture-notice", content: "Effort ok", display: true, excludeFromContext: true }, { triggerTurn: false }); });
}
`),
	);
	assert.equal(stdout.trim(), "done");
});

test("a notice-only command in a resumed session does not replay a previous answer", async () => {
	const { stdout } = await run(
		({ dir }) => ["-p", "--mode", "text", "--session", join(dir, "saved.jsonl"), "-e", join(dir, "notice.ts")],
		({ dir, cwd }) => {
			const timestamp = new Date().toISOString();
			const entries = [
				{ type: "session", version: 3, id: "saved", timestamp, cwd },
				{ type: "message", id: "old", parentId: null, timestamp, message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "previous answer" }] } },
			];
			writeFileSync(join(dir, "saved.jsonl"), entries.map(entry => JSON.stringify(entry)).join("\n") + "\n");
			writeFileSync(join(dir, "notice.ts"), `export default function (pi) {
	pi.registerCommand("notice", { handler: async () => {
		pi.sendMessage({ customType: "fixture-notice", content: "Notice", display: true }, { triggerTurn: false });
	} });
}
`);
		},
		"/notice",
	);
	assert.equal(stdout.trim(), "");
});

test("project verification preserves the actual answer in text mode", async () => {
	const { stdout } = await run(
		({ dir }) => ["-p", "--mode", "text", "-e", join(dir, "verify.ts")],
		({ dir }) => writeFileSync(join(dir, "verify.ts"), `export default function (pi) {
	let sent = false;
	pi.on("agent_end", () => {
		if (sent) return;
		sent = true;
		pi.sendMessage({ customType: "project-test-followup", content: "Check it", display: false }, { deliverAs: "followUp", triggerTurn: true });
	});
}`), undefined, 2,
	);
	assert.deepEqual(stdout.trim().split(/\r?\n/), ["done", "Verified: done with tests"]);
});
