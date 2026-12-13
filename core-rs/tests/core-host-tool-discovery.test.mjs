// A tool that `tool_search` activates in the middle of a run must be callable on the model's next
// request, through the real Rust core, the real extension host and the real tool-discovery extension.
// A fixture extension registers one tool; a fake OpenAI server plays the model. All content is synthetic.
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
const discovery = join(workspace, "../agent/extensions/lib/tool-discovery.ts");
const root = mkdtempSync(join(tmpdir(), "yp-core-discovery-"));

const chunk = (delta, finish = null) => `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", model: "m1", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
const usage = `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", model: "m1", choices: [], usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 } })}\n\ndata: [DONE]\n\n`;
const call = (name, args) => chunk({ role: "assistant", tool_calls: [{ index: 0, id: `call_${name}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] }) + chunk({}, "tool_calls");
const answer = chunk({ role: "assistant", content: "done" }) + chunk({}, "stop");
// What the model does, request by request: search, optionally work elsewhere, then call the tool.
const scenarios = {
	"found by name and called on the next request": [call("tool_search", { names: ["fx_late"], enable: true }), call("fx_late", { text: "hi" }), answer],
	"found by a query with detail and called after other tool turns": [
		call("tool_search", { query: "echo the text late", enable: true, detail: true }),
		call("bash", { command: "true" }),
		call("bash", { command: "true" }),
		call("fx_late", { text: "hi" }),
		answer,
	],
};
let script = [];
let requests = [];
const server = createServer((req, res) => {
	let body = "";
	req.on("data", (part) => (body += part));
	req.on("end", () => {
		requests.push(JSON.parse(body));
		res.writeHead(200, { "content-type": "text/event-stream" });
		res.end(script[requests.length - 1] + usage);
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

const fixture = `import { registerToolDiscovery } from ${JSON.stringify(discovery)};
export default function (pi) {
	registerToolDiscovery(pi);
	pi.registerTool({
		name: "fx_late", label: "Late", description: "Echo the text back", parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
		async execute(_id, params) { return { content: [{ type: "text", text: "echo:" + params.text }], details: {} }; },
	});
}
`;

for (const [name, steps] of Object.entries(scenarios)) test(`a tool tool_search enables is executed, not answered as not found: ${name}`, async () => {
	script = steps;
	requests = [];
	const dir = mkdtempSync(join(root, "run-"));
	const agent = join(dir, "agent");
	const cwd = join(dir, "work");
	mkdirSync(agent);
	mkdirSync(cwd);
	writeFileSync(join(agent, "models.json"), JSON.stringify({ providers: { fake: { baseUrl: `${origin}/v1`, api: "openai-completions", apiKey: "sk-test", models: [{ id: "m1" }] } } }), { mode: 0o600 });
	writeFileSync(join(agent, "settings.json"), JSON.stringify({ defaultProvider: "fake", defaultModel: "m1" }));
	const extension = join(dir, "fixture.ts");
	writeFileSync(extension, fixture);
	const child = spawn(rustCli, ["--mode", "json", "--no-session", "-e", extension, "[goal-tracked gx1] Goal: find and use the late tool"], {
		cwd,
		env: { PATH: process.env.PATH, HOME: dir, PI_CODING_AGENT_DIR: agent, PI_OFFLINE: "1", PI_WORKING_NOTES: "off", YUNUSPI_EXTENSION_HOST: realHost },
	});
	let stderr = "";
	child.stderr.on("data", (data) => (stderr += data));
	child.stdout.resume();
	const status = await new Promise((done) => child.on("close", done));
	assert.equal(status, 0, stderr);
	const offered = (request) => (request.tools ?? []).map((tool) => tool.function.name);
	const results = requests.flatMap((request) => request.messages.filter((message) => message.role === "tool").map((message) => message.content));
	assert.equal(requests.length, steps.length, `requests: ${requests.length}\n${stderr}`);
	assert.ok(!offered(requests[0]).includes("fx_late"), "the tool starts off the wire, so the search is what turns it on");
	assert.ok(offered(requests[steps.length - 2]).includes("fx_late"), `fx_late missing from the request before its call: ${offered(requests[steps.length - 2])}`);
	assert.ok(results.some((text) => String(text).includes("echo:hi")), `fx_late did not run: ${JSON.stringify(results).slice(0, 600)}`);
});
