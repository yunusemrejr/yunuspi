// `yunuspi-core` against the JavaScript core on the session HTML export: the same session files
// go through `--export` and the `export_html` command of each core, and the pages are compared
// byte for byte. The one thing normalised is the random id an older session format gets when it is
// upgraded in memory (see `normalised`); everything else, the redaction and the theme included,
// must be equal.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const workspace = fileURLToPath(new URL("..", import.meta.url));
const jsCli = join(workspace, "../core/coding-agent/src/cli.js");
const rustCli = join(process.env.CARGO_TARGET_DIR ?? join(workspace, "target"), "debug", "yunuspi-core");
const root = mkdtempSync(join(tmpdir(), "yp-export-"));
const posix = process.platform !== "win32";

before(() => execFileSync("cargo", ["build", "-j", "4", "--locked", "-p", "yunuspi-core"], { cwd: workspace, stdio: "inherit" }));
after(() => rmSync(root, { recursive: true, force: true }));

// ---- fixtures ------------------------------------------------------------------------------

// None of these may appear in any page.
const SECRET = {
	output: "sk-fake-TOOL-OUTPUT-1111",
	args: "sk-fake-ARGUMENTS-2222",
	thinking: "sk-fake-THINKING-3333",
	image: "sk-fake-IMAGE-4444",
	bash: "sk-fake-BASH-5555",
	custom: "sk-fake-CUSTOM-6666",
	summary: "sk-fake-SUMMARY-7777",
	cwd: "/home/user/secret-project",
	details: "sk-fake-DETAILS-8888",
	hook: "sk-fake-HOOK-9999",
};

const stamp = "2026-12-10T10:00:00.000Z";
const line = (entry) => (typeof entry === "string" ? entry : JSON.stringify(entry));
const jsonl = (entries, tail = "") => `${entries.map(line).join("\n")}\n${tail}`;
const message = (id, parentId, body) => ({ type: "message", id, parentId, timestamp: stamp, message: body });

const header = { type: "session", version: 3, id: "0b6e7c1a-0000-4000-8000-000000000001", timestamp: stamp, cwd: SECRET.cwd, parentSession: SECRET.cwd, apiKey: SECRET.custom };
const cost = { input: 0.0000123, output: 1e-7, cacheRead: 0, cacheWrite: 2.5e21, total: 0.1 + 0.2, billing: SECRET.details };

// Hand-written JSON the JavaScript side cannot produce from a value: integers beyond 2^53.
const bigUsage = `{"type":"message","id":"a2","parentId":"r1","timestamp":"${stamp}","message":{"role":"assistant","provider":"p","model":"m","api":"x","stopReason":"stop","content":[{"type":"text","text":"big"}],"usage":{"input":12345678901234567890,"output":9007199254740993,"cacheRead":-5,"totalTokens":1E3,"reasoning":0.5,"cost":{"input":1e21,"output":123456789012345680000,"total":1.0}}}}`;

const rich = jsonl([
	header,
	{ type: "model_change", id: "m1", parentId: null, timestamp: stamp, provider: "p", modelId: "m", apiKey: SECRET.custom },
	{ type: "thinking_level_change", id: "l1", parentId: "m1", timestamp: stamp, thinkingLevel: "high" },
	message("u1", "l1", { role: "user", timestamp: 1765360000000, content: [{ type: "text", text: "héllo \u{1F600} </script>   \u0001 \u007f \"q\" \\ \n" }, { type: "image", data: SECRET.image, mimeType: "image/png" }] }),
	message("u2", "l1", { role: "user", timestamp: 1765360000001, content: "a plain string" }),
	message("a1", "u1", {
		role: "assistant", provider: "p", model: "m", api: "x", stopReason: "toolUse", responseId: SECRET.details, errorMessage: SECRET.details,
		content: [
			{ type: "thinking", thinking: SECRET.thinking, thinkingSignature: SECRET.thinking },
			{ type: "text", text: "reading" },
			{ type: "toolCall", id: "c1", name: "read", arguments: { path: SECRET.args, 7: SECRET.args } },
			{ type: "toolCall", id: "c2", name: "bash" },
			{ type: "audio", data: SECRET.image },
			null,
		],
		usage: { input: 10, output: 5, cacheRead: 2, cacheWrite: 0, totalTokens: 17, reasoning: 0, cost, raw: SECRET.details },
	}),
	message("r1", "a1", { role: "toolResult", toolCallId: "c1", toolName: "read", isError: false, content: [{ type: "text", text: SECRET.output }], details: { diff: SECRET.details } }),
	bigUsage,
	message("a3", "a2", { role: "assistant", content: [{ type: "text", text: "no usage" }], usage: "x" }),
	message("a4", "a3", { role: "assistant", content: [{ type: "thinking", thinking: SECRET.thinking }], usage: { input: 1 } }),
	message("b1", "a4", { role: "bashExecution", command: SECRET.bash, output: SECRET.bash }),
	message("c2", "b1", { role: "custom", customType: "x", content: SECRET.custom, display: true }),
	{ type: "custom", id: "x1", parentId: "c2", timestamp: stamp, customType: "memory", data: { note: SECRET.custom } },
	{ type: "custom", id: "x2", parentId: "x1", timestamp: stamp, customType: "session-metrics-v1", data: { version: 1, segment: SECRET.hook, startedAt: 12, hooks: { zeta: { calls: 3, ms: 1.5, beforeHash: "0123abcd", afterHash: "ABCDEF01", note: SECRET.hook }, 10: { errors: 2 }, 2: { calls: -1, ms: 4 }, "bad name": { calls: 1 }, alpha: "text" }, events: { swarms: 2, other: SECRET.hook } } },
	{ type: "custom", id: "x3", parentId: "x2", timestamp: stamp, customType: "session-metrics-v1", data: { hooks: [{ name: "context", calls: 1 }, { name: SECRET.hook, calls: 1 }, 5], events: [] } },
	// Written out: an object literal with `__proto__` sets a prototype, not a property.
	`{"type":"custom","id":"x3b","parentId":"x3","timestamp":"${stamp}","customType":"session-metrics-v1","data":{"hooks":{"__proto__":{"calls":9,"errors":1},"keep":{"calls":1}}}}`,
	{ type: "custom", id: "x4", parentId: "x3b", timestamp: stamp, customType: "subagent-cost-v1", data: { runId: "run-1", mode: "a b", state: "done", results: [{ index: 0, status: "ok", exitCode: 1, task: SECRET.hook, usage: { input: 4, model: SECRET.hook }, evidence: { version: 1, outcomeReason: "no_underscore", attemptCount: 2, output: "present", text: SECRET.hook } }, 7, null] } },
	{ type: "custom", id: "x5", parentId: "x4", timestamp: stamp, customType: "subagent-cost-v1", data: { recoveredForSessionId: "someone-else", runId: "other" } },
	{ type: "custom", id: "x6", parentId: "x4", timestamp: stamp, customType: "subagent-cost-v1", data: { recoveredForSessionId: header.id, runId: "mine", state: "done" } },
	{ type: "custom", id: "x7", parentId: "x6", timestamp: stamp, customType: "subagent-lifecycle-v1", data: { runId: "run-2", state: "started", note: SECRET.hook } },
	{ type: "custom", id: "x8", parentId: "x7", timestamp: stamp, customType: "quality-review-v1", data: { revision: 3, reviewed: -1, disposition: "needs_work", note: SECRET.hook } },
	{ type: "compaction", id: "k1", parentId: "x8", timestamp: stamp, summary: SECRET.summary, firstKeptEntryId: "u1", tokensBefore: 9 },
	{ type: "branch_summary", id: "k2", parentId: "k1", timestamp: stamp, summary: SECRET.summary, fromId: "u1" },
	{ type: "label", id: "k3", parentId: "k2", timestamp: stamp, targetId: "u1", label: SECRET.summary },
	{ type: "session_info", id: "k4", parentId: "k3", timestamp: stamp, name: SECRET.summary },
	{ type: "something_new", id: "k5", parentId: "k4", timestamp: stamp, payload: SECRET.summary },
	message("u9", "u2", { role: "user", timestamp: 1765360000002, content: [{ type: "text", text: "the branch the conversation ends on" }] }),
]);

// An interrupted write leaves a last line that is not whole.
const interrupted = jsonl([header, message("u1", null, { role: "user", timestamp: 1, content: "whole" })], '{"type":"message","id":"u2","parentId":"u1","message":{"role":"us');

// Format 1 has no ids; format 2 has them but names a role differently.
const version1 = jsonl([
	{ type: "session", id: "legacy-one", timestamp: stamp, cwd: SECRET.cwd },
	{ type: "message", timestamp: stamp, message: { role: "user", content: "first", timestamp: 1 } },
	{ type: "message", timestamp: stamp, message: { role: "assistant", content: [{ type: "text", text: "second" }], provider: "p", model: "m", usage: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 3, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } } },
	{ type: "message", timestamp: stamp, message: { role: "user", content: "third", timestamp: 3 } },
	{ type: "compaction", timestamp: stamp, summary: SECRET.summary, firstKeptEntryIndex: 1, tokensBefore: 5 },
	{ type: "message", timestamp: stamp, message: { role: "user", content: "after", timestamp: 4 } },
]);
const version2 = jsonl([
	{ type: "session", version: 2, id: "legacy-two", timestamp: stamp, cwd: SECRET.cwd },
	message("h1", null, { role: "user", content: "first", timestamp: 1 }),
	message("h2", "h1", { role: "hookMessage", customType: "x", content: SECRET.custom, display: true, timestamp: 2 }),
	message("h3", "h2", { role: "assistant", content: [{ type: "text", text: "reply" }], timestamp: 3 }),
]);
const headerOnly = jsonl([header]);

// ---- boxes: one per run, laid out alike -------------------------------------------------------

function box(files = {}, settings = {}, themes = {}) {
	const dir = mkdtempSync(join(root, "run-"));
	const agent = join(dir, "agent");
	const cwd = join(dir, "work");
	mkdirSync(join(agent, "themes"), { recursive: true });
	mkdirSync(cwd);
	writeFileSync(join(agent, "models.json"), JSON.stringify({ providers: { p: { baseUrl: "http://127.0.0.1:9/v1", api: "openai-completions", apiKey: "sk-test-never-shown-4711", models: [{ id: "m" }] } } }), { mode: 0o600 });
	writeFileSync(join(agent, "settings.json"), JSON.stringify({ defaultProvider: "p", defaultModel: "m", ...settings }));
	for (const [name, theme] of Object.entries(themes)) writeFileSync(join(agent, "themes", `${name}.json`), typeof theme === "string" ? theme : JSON.stringify(theme));
	for (const [name, content] of Object.entries(files)) writeFileSync(join(cwd, name), content);
	return { dir, agent, cwd };
}

const pair = (...args) => ({ js: box(...args), rust: box(...args) });

// A core in RPC mode opens the folder a session names, so the session has to name the box's own.
const reopened = (b) => writeFileSync(join(b.cwd, "session.jsonl"), readFileSync(join(b.cwd, "session.jsonl"), "utf8").replaceAll(SECRET.cwd, b.cwd));

const environment = (b, extra = {}) => ({ PATH: process.env.PATH, HOME: b.dir, PI_CODING_AGENT_DIR: b.agent, PI_OFFLINE: "1", ...extra });
const program = (kind) => (kind === "js" ? [process.execPath, [jsCli]] : [rustCli, []]);

function exportCommand(kind, b, args, extra = {}) {
	const [file, first] = program(kind);
	const result = spawnSync(file, [...first, "--no-extensions", ...args], { cwd: b.cwd, env: environment(b, extra), encoding: "utf8", timeout: 60_000 });
	return { code: result.status, stdout: result.stdout.replaceAll(b.dir, "<box>"), stderr: result.stderr.replaceAll(b.dir, "<box>") };
}

const children = new Set();
afterEach(() => {
	for (const child of children) child.kill("SIGKILL");
	children.clear();
});

/** One core in RPC mode with the commands answered by `ask`. */
function rpc(kind, b, args, extra = {}) {
	const [file, first] = program(kind);
	const child = spawn(file, [...first, "--no-extensions", "--mode", "rpc", ...args], { cwd: b.cwd, env: environment(b, extra) });
	children.add(child);
	const records = [];
	let rest = "";
	let stderr = "";
	const waiting = [];
	child.stdout.on("data", (data) => {
		rest += data;
		const lines = rest.split("\n");
		rest = lines.pop();
		for (const text of lines) if (text.startsWith("{")) records.push(JSON.parse(text));
		for (const check of [...waiting]) check();
	});
	child.stderr.on("data", (data) => (stderr += data));
	const closed = new Promise((done) => child.on("close", done));
	return {
		ask(command) {
			child.stdin.write(`${JSON.stringify(command)}\r\n`);
			return new Promise((resolve, reject) => {
				const timer = setTimeout(() => reject(new Error(`no answer to ${command.type}; saw ${records.map((r) => r.type)}\n${stderr}`)), 30_000);
				const check = () => {
					const found = records.find((r) => r.type === "response" && r.id === command.id);
					if (!found) return;
					clearTimeout(timer);
					waiting.splice(waiting.indexOf(check), 1);
					resolve(found);
				};
				waiting.push(check);
				check();
			});
		},
		async close() {
			child.stdin.end();
			await closed;
		},
	};
}

// ---- comparing pages -------------------------------------------------------------------------

const payloadPattern = /(<script id="session-data"[^>]*>)([^<]+)(<\/script>)/;
const decoded = (html) => Buffer.from(html.match(payloadPattern)[2], "base64").toString("utf8");
const payloadOf = (html) => JSON.parse(decoded(html));

/**
 * An older session format gets a random 8-hex id for each entry when it is read. The ids are
 * numbered in the order they appear, so two pages with the same shape compare equal.
 */
function normalised(html) {
	const seen = new Map();
	const data = decoded(html).replace(/"(id|parentId|leafId)":"([0-9a-f]{8})"/g, (_, key, id) => {
		if (!seen.has(id)) seen.set(id, `id-${seen.size + 1}`);
		return `"${key}":"${seen.get(id)}"`;
	});
	return html.replace(payloadPattern, (_, open, __, close) => open + Buffer.from(data).toString("base64") + close);
}

function samePage(js, rust, { legacy = false } = {}) {
	assert.ok(js.length > 100_000 && rust.length > 100_000, "a page holds the template and both scripts");
	if (legacy) {
		const [a, b] = [decoded(normalised(rust)), decoded(normalised(js))];
		const at = [...a].findIndex((ch, i) => ch !== b[i]);
		assert.equal(a, b, `the data differs at ${at}: rust ...${a.slice(Math.max(0, at - 60), at + 120)} / js ...${b.slice(Math.max(0, at - 60), at + 120)}`);
		js = normalised(js);
		rust = normalised(rust);
	}
	// The data first, readably, then the whole page.
	assert.deepEqual(payloadOf(rust), payloadOf(js));
	assert.equal(decoded(rust), decoded(js), "the data is the same value but is written differently");
	assert.equal(rust.length, js.length, "the pages differ in length");
	assert.ok(rust === js, "the pages differ");
}

const page = (b, name) => readFileSync(join(b.cwd, name), "utf8");

// ---- --export --------------------------------------------------------------------------------

describe("--export on session files", () => {
	for (const [name, content, legacy] of [
		["a session with every kind of entry", rich, false],
		["a session whose last line was cut off", interrupted, false],
		["a session in format 1", version1, true],
		["a session in format 2", version2, true],
		["a session with a header only", headerOnly, false],
	]) {
		test(name, () => {
			const boxes = pair({ "session.jsonl": content });
			const run = Object.fromEntries(Object.entries(boxes).map(([kind, b]) => [kind, exportCommand(kind, b, ["--export", "session.jsonl", "out.html"], { COLORFGBG: "15;0" })]));
			assert.deepEqual(run.rust, run.js);
			if (name === "a session with a header only") {
				assert.equal(run.js.code, 0);
				return;
			}
			assert.equal(run.js.code, 0, run.js.stderr);
			assert.match(run.js.stdout, /^Exported to: <box>\/work\/out\.html\n$/);
			const [js, rust] = [page(boxes.js, "out.html"), page(boxes.rust, "out.html")];
			samePage(js, rust, { legacy });
			// What the page may not hold, whatever the other core does.
			for (const secret of Object.values(SECRET)) assert.ok(!rust.includes(secret), `${secret} is in the page`);
			// The session file is read and left alone.
			assert.equal(readFileSync(join(boxes.rust.cwd, "session.jsonl"), "utf8"), content);
		});
	}

	test("the page is named after the session when no name is given", () => {
		const boxes = pair({ "my-session.jsonl": rich });
		const run = Object.fromEntries(Object.entries(boxes).map(([kind, b]) => [kind, exportCommand(kind, b, ["--export", "my-session.jsonl"])]));
		assert.deepEqual(run.rust, run.js);
		assert.match(run.js.stdout, /Exported to: <box>\/work\/yunuspi-session-my-session\.html\n/);
		samePage(page(boxes.js, "yunuspi-session-my-session.html"), page(boxes.rust, "yunuspi-session-my-session.html"));
	});

	test("the page goes into a folder that is made, privately, and replaces an older page", () => {
		const boxes = pair({ "session.jsonl": version2, "out.html": "" });
		const outputs = {};
		for (const [kind, b] of Object.entries(boxes)) {
			mkdirSync(join(b.cwd, "keep"));
			writeFileSync(join(b.cwd, "keep", "old.html"), "old page");
			const run = exportCommand(kind, b, ["--export", "session.jsonl", "keep/old.html"]);
			assert.equal(run.code, 0, run.stderr);
			const exportsTo = exportCommand(kind, b, ["--export", "session.jsonl", "made/deeper/new.html"]);
			assert.equal(exportsTo.code, 0, exportsTo.stderr);
			const files = ["keep/old.html", "made/deeper/new.html"].map((name) => join(b.cwd, name));
			outputs[kind] = {
				replaced: readFileSync(files[0], "utf8").length > 100_000,
				modes: posix ? [...files, join(b.cwd, "made"), join(b.cwd, "made/deeper")].map((path) => statSync(path).mode & 0o777) : [],
				leftover: [join(b.cwd, "keep"), join(b.cwd, "made/deeper")].flatMap((folder) => readdirSync(folder)),
			};
		}
		assert.deepEqual(outputs.rust, outputs.js);
		assert.equal(outputs.js.replaced, true);
		if (posix) assert.deepEqual(outputs.js.modes.slice(0, 2), [0o600, 0o600]);
		assert.deepEqual(outputs.js.leftover.filter((name) => name.startsWith(".session-export-")), []);
	});

	test("the page may not replace the session it came from, by name or by link", { skip: !posix }, () => {
		const boxes = pair({ "session.jsonl": rich });
		for (const [kind, b] of Object.entries(boxes)) symlinkSync(join(b.cwd, "session.jsonl"), join(b.cwd, "alias.jsonl"));
		for (const output of ["session.jsonl", "./session.jsonl", "alias.jsonl", "../work/session.jsonl"]) {
			const run = Object.fromEntries(Object.entries(boxes).map(([kind, b]) => [kind, exportCommand(kind, b, ["--export", "session.jsonl", output])]));
			assert.deepEqual(run.rust, run.js, output);
			assert.equal(run.js.code, 1);
			assert.match(run.js.stderr, /Export output must not overwrite the source session/);
		}
		for (const b of Object.values(boxes)) assert.equal(readFileSync(join(b.cwd, "session.jsonl"), "utf8"), rich);
	});

	test("what is not a session is refused with the same words", () => {
		const boxes = pair({ "empty.jsonl": "", "text.jsonl": "this is not a session\n", "array.jsonl": '[1,2]\n{"type":"message"}\n' });
		for (const args of [["--export", "missing.jsonl"], ["--export", "empty.jsonl"], ["--export", "text.jsonl"], ["--export", "array.jsonl"]]) {
			const run = Object.fromEntries(Object.entries(boxes).map(([kind, b]) => [kind, exportCommand(kind, b, args)]));
			assert.equal(run.js.code, 1, args.join(" "));
			assert.deepEqual(run.rust, run.js, args.join(" "));
		}
		assert.match(exportCommand("rust", boxes.rust, ["--export", "missing.jsonl"]).stderr, /^Error: File not found: <box>\/work\/missing\.jsonl\n$/);
		assert.match(exportCommand("rust", boxes.rust, ["--export", "empty.jsonl"]).stderr, /^Error: Session file is empty or invalid: <box>\/work\/empty\.jsonl\n$/);
	});
});

// ---- the theme of --export: the terminal's, from COLORFGBG ----------------------------------------

describe("--export themes", () => {
	for (const colorfgbg of [undefined, "15;0", "0;15", "0;7", "7;0", "15;default;0", "default;default", "garbage", "0;231", "12;8", "0;300", ""]) {
		test(`COLORFGBG ${JSON.stringify(colorfgbg)}`, () => {
			const boxes = pair({ "session.jsonl": version2 });
			const extra = colorfgbg === undefined ? {} : { COLORFGBG: colorfgbg };
			const run = Object.fromEntries(Object.entries(boxes).map(([kind, b]) => [kind, exportCommand(kind, b, ["--export", "session.jsonl", "out.html"], extra)]));
			assert.deepEqual(run.rust, run.js);
			samePage(page(boxes.js, "out.html"), page(boxes.rust, "out.html"), { legacy: true });
		});
	}
});

// ---- export_html: the theme of the settings ----
// The sessions here are in the current format and already hold a model and a thinking level: the
// JavaScript core adds an entry of its own for a session that has none when it opens it.------------------------------------------------

const dark = JSON.parse(readFileSync(join(workspace, "../core/coding-agent/src/modes/interactive/theme/dark.json"), "utf8"));
const light = JSON.parse(readFileSync(join(workspace, "../core/coding-agent/src/modes/interactive/theme/light.json"), "utf8"));

const custom = {
	// Variables, numbers (ANSI 256 colours), empty text and an export section.
	mine: { ...dark, name: "mine", vars: { ...dark.vars, brand: "#8a2be2", grey: 244 }, colors: { ...dark.colors, accent: "brand", muted: "grey", userMessageBg: "#223344", border: 33, dim: "" }, export: { pageBg: "#101820", cardBg: "#182430" } },
	// No export section: the colours come from the user message background.
	derived: { ...dark, name: "derived", colors: { ...dark.colors, userMessageBg: "#f0e6d2", text: "" } },
	// A variable that names another variable, a missing optional colour.
	chained: { ...dark, name: "chained", vars: { a: "b", b: "#abcdef" }, colors: (({ scrollbarTrack, thinkingMax, ...rest }) => ({ ...rest, accent: "a" }))(dark.colors) },
	named_light: { ...light, name: "light" },
	// Invalid ones, which neither core can load.
	broken: { ...dark, name: "broken", colors: (({ accent, ...rest }) => rest)(dark.colors) },
	unknown_variable: { ...dark, name: "unknown_variable", colors: { ...dark.colors, accent: "nowhere" } },
	short_colour: { ...dark, name: "short_colour", colors: { ...dark.colors, accent: "#abc" } },
	out_of_range: { ...dark, name: "out_of_range", colors: { ...dark.colors, accent: 256 } },
	not_json: "{ this is not json",
	"has space": { ...dark, name: "has space" },
};

describe("export_html themes", () => {
	const answers = async (kind, b, outputPath, extra) => {
		reopened(b);
		const run = rpc(kind, b, ["--session", join(b.cwd, "session.jsonl")], extra);
		const reply = await run.ask({ id: "1", type: "export_html", outputPath });
		await run.close();
		return { ...reply, data: reply.data && { ...reply.data, path: reply.data.path.replaceAll(b.dir, "<box>") }, error: reply.error?.replaceAll(b.dir, "<box>") };
	};

	for (const [theme, colorfgbg] of [
		[undefined, undefined],
		[undefined, "0;15"],
		["dark", "0;15"],
		["light", "15;0"],
		["mine", "0;15"],
		["derived", undefined],
		["chained", undefined],
		["named_light", undefined],
		["broken", "0;15"],
		["unknown_variable", undefined],
		["short_colour", undefined],
		["out_of_range", undefined],
		["not_json", undefined],
		["has space", undefined],
		["missing", "0;15"],
		["light/dark", "0;15"],
		["light/dark", "15;0"],
		["../themes/mine", undefined],
	]) {
		test(`theme ${JSON.stringify(theme)} on COLORFGBG ${JSON.stringify(colorfgbg)}`, async () => {
			const settings = theme === undefined ? {} : { theme };
			const boxes = pair({ "session.jsonl": rich }, settings, custom);
			const extra = colorfgbg === undefined ? {} : { COLORFGBG: colorfgbg };
			const [js, rust] = await Promise.all([answers("js", boxes.js, "out.html", extra), answers("rust", boxes.rust, "out.html", extra)]);
			assert.deepEqual(rust, js);
			assert.equal(js.success, true, JSON.stringify(js));
			samePage(page(boxes.js, "out.html"), page(boxes.rust, "out.html"));
		});
	}
});

// ---- export_html: the rest of the command -----------------------------------------------------

describe("export_html", () => {
	const ask = async (kind, b, args, command, extra) => {
		if (existsSync(join(b.cwd, "session.jsonl"))) reopened(b);
		const run = rpc(kind, b, args, extra);
		const reply = await run.ask({ id: "1", type: "export_html", ...command });
		await run.close();
		return { ...reply, data: reply.data && { ...reply.data, path: reply.data.path.replaceAll(b.dir, "<box>") }, error: reply.error?.replaceAll(b.dir, "<box>") };
	};

	test("a session with every kind of entry, named and unnamed, at a path with ~", async () => {
		const boxes = pair({ "session.jsonl": rich });
		for (const command of [{ outputPath: "out.html" }, {}, { outputPath: null }, { outputPath: "" }, { outputPath: "~/pages/home.html" }, { outputPath: "../work/sub/../out2.html" }]) {
			const [js, rust] = await Promise.all(["js", "rust"].map((kind) => ask(kind, boxes[kind], ["--session", join(boxes[kind].cwd, "session.jsonl")], command)));
			assert.deepEqual(rust, js, JSON.stringify(command));
			assert.equal(js.success, true, JSON.stringify(js));
			const path = (b) => js.data.path.replace("<box>", b.dir);
			samePage(readFileSync(path(boxes.js), "utf8"), readFileSync(path(boxes.rust), "utf8"));
		}
		const [js, rust] = ["js", "rust"].map((kind) => readdirSync(boxes[kind].cwd).sort());
		assert.deepEqual(rust, js);
		assert.ok(js.includes("yunuspi-session-session.html"));
	});

	test("a page may not replace the session it came from", async () => {
		const boxes = pair({ "session.jsonl": rich });
		const [js, rust] = await Promise.all(["js", "rust"].map((kind) => ask(kind, boxes[kind], ["--session", join(boxes[kind].cwd, "session.jsonl")], { outputPath: "session.jsonl" })));
		assert.equal(js.success, false);
		assert.deepEqual(rust, js);
		assert.equal(readFileSync(join(boxes.rust.cwd, "session.jsonl"), "utf8"), rich.replaceAll(SECRET.cwd, boxes.rust.cwd));
	});

	// Both cores record the model and thinking level when a session starts, so even a session with no
	// conversation exports a page (with random ids and the current time, so only its shape is compared).
	test("a session with no conversation yet exports its start", async () => {
		const boxes = pair();
		const [js, rust] = await Promise.all(["js", "rust"].map((kind) => ask(kind, boxes[kind], [], { outputPath: "out.html" })));
		assert.deepEqual(rust, js);
		assert.equal(js.success, true, JSON.stringify(js));
		const types = (b) => payloadOf(page(b, "out.html")).entries.map((entry) => entry.type);
		assert.deepEqual(types(boxes.rust), types(boxes.js));
	});

	test("an output path that is not text is refused", async () => {
		const boxes = pair({ "session.jsonl": rich });
		const reply = await ask("rust", boxes.rust, ["--session", join(boxes.rust.cwd, "session.jsonl")], { outputPath: 5 });
		assert.equal(reply.success, false);
		assert.match(reply.error, /outputPath/);
	});
});
