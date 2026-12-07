// What an extension sees of a real run through `yunuspi-core` and the real extension host: `message_end` for every
// message, with the model it was requested from, and the Guardian's observations, which the Harness line of the
// desktop counts. A probe extension writes down what reaches it.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

const workspace = fileURLToPath(new URL("..", import.meta.url));
const rustCli = join(process.env.CARGO_TARGET_DIR ?? join(workspace, "target"), "debug", "yunuspi-core");
const realHost = join(workspace, "host/extension-host.mjs");
const observability = join(workspace, "../core/coding-agent/src/core/session-observability.js");
const root = mkdtempSync(join(tmpdir(), "yp-core-harness-"));

const chunk = (delta, finish = null) => `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", model: "m1", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
const usage = `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", model: "m1", choices: [], usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 } })}\n\ndata: [DONE]\n\n`;
let requests = 0;
const server = createServer((req, res) => {
	req.resume();
	req.on("end", () => {
		requests++;
		res.writeHead(200, { "content-type": "text/event-stream" });
		res.end(
			(requests === 1
				? chunk({ role: "assistant", tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "bash", arguments: JSON.stringify({ command: "echo probe" }) } }] }) + chunk({}, "tool_calls")
				: chunk({ role: "assistant", content: "done" }) + chunk({}, "stop")) + usage,
		);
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

const probe = `import fs from "node:fs";
import { sessionObservability } from ${JSON.stringify(observability)};
export default function (pi) {
	const note = (line) => fs.appendFileSync(process.env.PROBE_LOG, line + "\\n");
	pi.on("session_start", () => {
		sessionObservability()[Symbol.for("yunus-pi.health.v1")] = (kind) => note("health " + kind);
	});
	pi.on("message_end", (event) => note("message_end " + event.message.role + " " + (event.requestedModel?.id ?? "-")));
}
`;

test("message_end reaches handlers for every message and the Guardian observes the tool call of a prompt", async () => {
	requests = 0;
	const dir = mkdtempSync(join(root, "run-"));
	const agent = join(dir, "agent");
	const cwd = join(dir, "work");
	mkdirSync(agent);
	mkdirSync(cwd);
	const log = join(dir, "probe.log");
	writeFileSync(join(agent, "models.json"), JSON.stringify({ providers: { fake: { baseUrl: `${origin}/v1`, api: "openai-completions", apiKey: "sk-test", models: [{ id: "m1" }] } } }), { mode: 0o600 });
	writeFileSync(join(agent, "settings.json"), JSON.stringify({ defaultProvider: "fake", defaultModel: "m1" }));
	const extension = join(dir, "probe.mjs");
	writeFileSync(extension, probe);
	const child = spawn(rustCli, ["--mode", "json", "--no-session", "-e", extension, "run it"], {
		cwd,
		env: { PATH: process.env.PATH, HOME: dir, PI_CODING_AGENT_DIR: agent, PI_OFFLINE: "1", PI_WORKING_NOTES: "off", PROBE_LOG: log, YUNUSPI_EXTENSION_HOST: realHost },
	});
	let stderr = "";
	child.stderr.on("data", (data) => (stderr += data));
	child.stdout.resume();
	const status = await new Promise((done) => child.on("close", done));
	assert.equal(status, 0, stderr);
	const seen = readFileSync(log, "utf8").trim().split("\n");
	assert.equal(requests, 2);
	assert.deepEqual(
		seen.filter((line) => line.startsWith("message_end")),
		["message_end user -", "message_end assistant m1", "message_end toolResult -", "message_end assistant m1"],
	);
	assert.ok(seen.includes("health guardian.observing"), `the Guardian never observed the tool call: ${seen.join(" | ")}`);
});
