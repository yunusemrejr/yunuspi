// The owner's failure sequence, end to end: yunuspi-core in rpc mode as the desktop starts it, the real extensions
// loaded through the real host, and a scripted model on a local server (no paid or live call). A goal is set and
// paused, the core is stopped and started again on the same session, the goal is resumed, and the first reply
// after the resume spends its whole output limit on reasoning (stopReason "length", output == reasoning, no text,
// no tool call). The goal must carry on by itself.
import assert from "node:assert/strict";
import { OWNER_RULE } from "../../core/coding-agent/src/core/owner-rule.js";
import { execFileSync, spawn } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

const workspace = fileURLToPath(new URL("..", import.meta.url));
const repo = join(workspace, "..");
const rustCli = join(process.env.CARGO_TARGET_DIR ?? join(workspace, "target"), "debug", "yunuspi-core");
const realHost = join(workspace, "host/extension-host.mjs");
const root = mkdtempSync(join(tmpdir(), "yp-core-goal-"));

// ---- the scripted model: an OpenAI-style streaming server ------------------------------------------------------

/** What the model costs, in USD per million tokens. Replies are priced by their token counts. */
const PRICE = { input: 40, output: 120 };
const dollars = ({ prompt, completion }) => (prompt * PRICE.input + completion * PRICE.output) / 1e6;

const chunk = (delta, finish = null) => `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", model: "m1", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
const usageChunk = ({ prompt, completion, reasoning = 0 }) =>
	`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", model: "m1", choices: [], usage: { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion, completion_tokens_details: { reasoning_tokens: reasoning } } })}\n\ndata: [DONE]\n\n`;
const toolCalls = (calls) => calls.map(([name, args], index) => ({ index, id: `call_${index}`, type: "function", function: { name, arguments: JSON.stringify(args) } }));

/** A reply that answers in text. */
const say = (text, usage) => ({ usage, body: chunk({ role: "assistant", content: text }) + chunk({}, "stop") });
/** A reply that calls tools. */
const act = (calls, usage) => ({ usage, body: chunk({ role: "assistant", tool_calls: toolCalls(calls) }) + chunk({}, "tool_calls") });
/** The owner's failure: the output limit reached with every output token spent on reasoning, and nothing said or called. */
const overrun = (tokens, prompt) => ({
	usage: { prompt, completion: tokens, reasoning: tokens },
	body: chunk({ role: "assistant", reasoning_content: "Weighing the options once more. ".repeat(40) }) + chunk({}, "length"),
});

/** The requests the model saw, in order; `answer` decides each reply and may hold one back. */
const seen = [];
let answer = () => say("ok", { prompt: 10, completion: 5 });
const server = createServer((req, res) => {
	let text = "";
	req.on("data", (data) => (text += data));
	req.on("end", async () => {
		const request = JSON.parse(text);
		seen.push(request);
		const reply = await answer(request, seen.length - 1);
		res.writeHead(200, { "content-type": "text/event-stream" });
		res.end(reply.body + usageChunk(reply.usage));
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

// ---- the core, as the desktop starts it -------------------------------------------------------------------------

/** An agent directory with this repository's extensions, a provider that prices its model, and a project directory. */
function sandbox() {
	const dir = mkdtempSync(join(root, "run-"));
	const agent = join(dir, "agent");
	const cwd = join(dir, "work");
	const home = mkdtempSync(join(root, "home-"));
	mkdirSync(agent);
	mkdirSync(cwd);
	// The extensions import npm packages; from a scratch copy they resolve through this link, as from the checkout.
	for (const name of ["extensions", "scripts", "skills"]) cpSync(join(repo, "agent", name), join(agent, name), { recursive: true, filter: (source) => !source.includes("node_modules") });
	symlinkSync(join(repo, "node_modules"), join(agent, "node_modules"));
	const model = { id: "m1", reasoning: true, contextWindow: 100_000, maxTokens: 4000, cost: { input: PRICE.input, output: PRICE.output, cacheRead: 0, cacheWrite: 0 } };
	writeFileSync(join(agent, "models.json"), JSON.stringify({ providers: { fake: { baseUrl: `${origin}/v1`, api: "openai-completions", apiKey: "sk-test", models: [model] } } }), { mode: 0o600 });
	// Spend must stay clear of the course checks (soft $5) and below the goal's hard ceiling only while the baseline holds.
	// The thinking-time controller samples a level for the settings default; this test checks the overrun retry's own step down.
	writeFileSync(join(agent, "settings.json"), JSON.stringify({ defaultProvider: "fake", defaultModel: "m1", defaultThinkingLevel: "high", retry: { enabled: false }, run: { hardUsd: CEILING }, ml: { thoughtBudget: { enabled: false } } }));
	writeFileSync(join(cwd, "note.txt"), "draft\n");
	writeFileSync(join(cwd, "note.test.mjs"), `import assert from "node:assert/strict";\nimport { readFileSync } from "node:fs";\nimport { test } from "node:test";\ntest("note", () => assert.equal(readFileSync(new URL("./note.txt", import.meta.url), "utf8"), "final\\n"));\n`);
	return { dir, agent, cwd, home, sessions: join(dir, "transcripts") };
}

/** The goal's ceiling in the scenario: above what the goal spends, below what the whole session spends. */
const CEILING = 2;

/** An RPC core the test talks to line by line. */
class Core {
	constructor(box, thinking) {
		this.lines = [];
		this.stderr = "";
		this.waiters = [];
		const flags = ["--mode", "rpc", "--session-id", "desk-1", "--session-dir", box.sessions, "--no-approve", "--provider", "fake", "--model", "m1", "--thinking", thinking];
		this.child = spawn(rustCli, flags, {
			cwd: box.cwd,
			// The host-pressure guard holds shell commands while the machine is loaded; a shared runner's load average is not this test's to depend on.
			// A plain PATH: the shells of other tools on this one wrap commands in sandboxes of their own.
			// HOME lies outside the run folder, so the run folder is a dedicated harness root that holds the project: bash runs unwrapped,
			// as for a maintainer working in their checkout. The read-only wrapper binds every entry beside a protected folder under
			// /tmp, and a busy /tmp is past bubblewrap's 9000-argument cap.
			env: { PATH: `${dirname(process.execPath)}:/usr/local/bin:/usr/bin:/bin`, HOME: box.home, PI_CODING_AGENT_DIR: box.agent, PI_OFFLINE: "1", PI_WORKING_NOTES: "off", PI_SYSTEM_PRESSURE: "off", PI_DESKTOP_SESSION: "1", YUNUSPI_EXTENSION_HOST: realHost },
		});
		this.child.stderr.on("data", (data) => (this.stderr += data));
		let buffered = "";
		this.child.stdout.setEncoding("utf8");
		this.child.stdout.on("data", (data) => {
			buffered += data;
			for (let at = buffered.indexOf("\n"); at >= 0; at = buffered.indexOf("\n")) {
				const line = buffered.slice(0, at);
				buffered = buffered.slice(at + 1);
				if (line.startsWith("{")) this.lines.push(JSON.parse(line));
			}
			this.waiters = this.waiters.filter((waiter) => !waiter());
		});
		this.exited = new Promise((done) => this.child.on("close", (code, signal) => done({ code, signal })));
		this.nextId = 0;
	}

	send(command) {
		this.child.stdin.write(`${JSON.stringify(command)}\n`);
	}

	/** The first output line from `from` on that `match` accepts. */
	next(match, what, { from = 0, timeout = 60_000 } = {}) {
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.child.kill("SIGKILL");
				reject(new Error(`no ${what}; ${this.digest(from)}; stderr ${this.stderr.slice(-1000)}`));
			}, timeout);
			const check = () => {
				const found = this.lines.slice(from).find(match);
				if (found) clearTimeout(timer), resolve(found);
				return Boolean(found);
			};
			if (!check()) this.waiters.push(check);
		});
	}

	/** A bounded account of the run since `from`, for a failure message: a run that loops would otherwise print every event. */
	digest(from) {
		const lines = this.lines.slice(from);
		const turns = lines.filter((line) => line.type === "turn_start").length;
		const last = lines.slice(-12).map((line) => line.type + (line.method ? `:${line.method}` : ""));
		const notices = lines.filter((line) => line.type === "extension_ui_request" && line.method === "notify").map((line) => String(line.message).slice(0, 200));
		// What the model was told comes first: CI clips the annotation, and the answers explain a loop where the event types do not.
		return `${modelView()}; ${lines.length} events and ${turns} turns since the step began; notices ${JSON.stringify(notices.slice(-3))}; last ${JSON.stringify(last.slice(-6))}`;
	}

	async ask(command) {
		const id = `r${++this.nextId}`;
		this.send({ id, ...command });
		return this.next((line) => line.type === "response" && line.id === id, `response to ${command.type}`);
	}

	/** What the user sees as notices, in order. */
	notices() {
		return this.lines.filter((line) => line.type === "extension_ui_request" && line.method === "notify").map((line) => line.message);
	}
}

const sessionLines = (box) => {
	const file = readdirSync(box.sessions).find((name) => name.endsWith("_desk-1.jsonl"));
	return readFileSync(join(box.sessions, file), "utf8").trim().split("\n").map((line) => JSON.parse(line));
};
const goalStates = (box) => sessionLines(box).filter((entry) => entry.type === "custom" && entry.customType === "goal-state-v1").map((entry) => entry.data);

/** The tool result that answers the model's last reply, if that reply called a tool: which tool ran and what it returned. Notes the harness adds after the result do not hide it. */
function lastToolResult(request) {
	const at = request.messages.findLastIndex((entry) => entry.role === "assistant");
	const reply = request.messages[at];
	const result = request.messages[at + 1];
	if (!reply?.tool_calls || result?.role !== "tool") return undefined;
	return { name: reply.tool_calls.find((call) => call.id === result.tool_call_id)?.function.name, text: String(result.content) };
}
/** What the model was told by its tools, each distinct answer once, so a goal that cannot close shows why. */
const modelView = () => {
	const answers = new Map();
	for (const result of seen.map(lastToolResult)) if (result) answers.set(`${result.name}: ${result.text.slice(0, 700)}`, true);
	return `${seen.length} requests; tool results seen ${JSON.stringify([...answers.keys()].slice(-8))}`;
};
/** The text of every message after the model's last reply. */
const sinceLastReply = (request) => {
	const at = request.messages.findLastIndex((entry) => entry.role === "assistant");
	return request.messages.slice(at + 1).map((entry) => (typeof entry.content === "string" ? entry.content : (entry.content ?? []).map((part) => part.text).join("\n"))).join("\n");
};

// SIGTERM and the POSIX shell are part of the scenario.
test("a goal paused, restarted and resumed carries on past a reasoning overrun without a word from the user", { skip: process.platform === "win32" && "needs POSIX signals and a POSIX shell" }, async () => {
	const box = sandbox();
	const PRE = { prompt: 25_000, completion: 500 };
	const KICKOFF = { prompt: 3000, completion: 400 };
	const HELD = { prompt: 3500, completion: 300 };
	const OVERRUN = { prompt: 4200, tokens: 1200 };
	const STEP = { prompt: 4500, completion: 300 };
	let release;
	const held = new Promise((done) => (release = done));
	let resumed = false;
	answer = async (request, index) => {
		if (index === 0) return say("Hello.", PRE);
		if (index === 1) return act([["read", { path: "note.txt" }]], KICKOFF);
		if (index === 2) {
			await held;
			return say("Still on it.", HELD);
		}
		const result = lastToolResult(request);
		if (!result) {
			// The harness's own follow-up gets the real work; the first reply after the resume is the owner's failure.
			if (/\[harness\] Your last reply spent/.test(sinceLastReply(request))) return act([["write", { path: "note.txt", content: "final\n" }]], STEP);
			if (!resumed) return say("You are welcome.", STEP);
			resumed = false;
			return overrun(OVERRUN.tokens, OVERRUN.prompt);
		}
		if (result.name === "write") return act([["bash", { command: "node --test note.test.mjs" }]], STEP);
		if (result.name === "bash") return act([["goal", { action: "complete", results: [{ id: "C1", evidence: "note.txt now reads final; node --test note.test.mjs passed, exit 0" }, { id: "V", evidence: "node --test note.test.mjs: 1 test passed, exit 0" }] }]], STEP);
		if (/Goal achieved/.test(result.text)) return say("note.txt reads final and the test passes.", STEP);
		// Closing a goal asks for one review of the work first.
		return act([["goal", { action: "complete" }]], STEP);
	};
	const expected = { before: dollars(PRE), pause: dollars(PRE) + dollars(KICKOFF) + dollars(HELD) };

	// 1. The desktop's first run: a turn before the goal, then a goal paused while its second turn is in progress.
	let core = new Core(box, "high");
	await core.ask({ type: "get_state" });
	await core.ask({ type: "prompt", message: "hello" });
	await core.next((line) => line.type === "agent_settled", "pre-goal turn settled");
	const goalAt = core.lines.length;
	await core.ask({ type: "prompt", message: "/goal Make note.txt say final" });
	await core.next((line) => line.type === "extension_ui_request" && /^Goal g\w+ set with/.test(line.message ?? ""), "goal set", { from: goalAt });
	while (seen.length < 3) await new Promise((done) => setTimeout(done, 50));
	assert.equal((await core.ask({ type: "prompt", message: "/goal pause", streamingBehavior: "steer" })).success, true);
	release();
	await core.next((line) => line.type === "agent_settled", "paused goal turn settled", { from: goalAt });
	assert.equal(goalStates(box).at(-1).status, "paused");
	assert.equal(seen.length, 3, "a paused goal sends no continuation");

	// 2. Quit: the desktop ends the core with SIGTERM.
	core.child.kill("SIGTERM");
	const ended = await core.exited;
	// The core handles SIGTERM itself and exits with the shell's 128 + 15.
	assert.ok(ended.code === 143 || ended.signal === "SIGTERM", `the core ended on SIGTERM as ${JSON.stringify(ended)}; ${core.stderr.slice(-500)}`);

	// 3. Relaunch on the same session, with the level the desktop saved, and resume.
	core = new Core(box, "high");
	try {
		const state = await core.ask({ type: "get_state" });
		assert.equal(state.data.sessionId, "desk-1");
		resumed = true;
		const from = core.lines.length;
		assert.equal((await core.ask({ type: "prompt", message: "/goal resume" })).success, true);
		const done = await core.next((line) => line.type === "extension_ui_request" && /^Goal g\w+ achieved\.$/.test(line.message ?? ""), "the goal achieved on its own", { from, timeout: 60_000 });
		await core.next((line) => line.type === "agent_settled" && core.lines.indexOf(line) > core.lines.indexOf(done), "the closing turn settled", { from });
		const afterResume = seen.slice(3);
		for (const [index, request] of seen.entries()) {
			const system = request.messages.filter(m => m.role === "system" || m.role === "developer").map(m => m.content).join("\n");
			assert.equal(system.split(OWNER_RULE).length - 1, 1, `exactly one full constitution on request ${index}`);
		}
		assert.equal(readFileSync(join(box.cwd, "note.txt"), "utf8"), "final\n");

		// The retry: the overrun reply, then the harness's follow-up one thinking step lower.
		assert.equal(afterResume[0].reasoning_effort, "high");
		assert.match(sinceLastReply(afterResume[0]), /\[goal-tracked g\w+\] Goal: Make note.txt say final/);
		assert.equal(afterResume[1].reasoning_effort, "medium", "the retry thinks one step lower");
		assert.match(sinceLastReply(afterResume[1]), /\[harness\] Your last reply spent the whole output limit on reasoning/);
		const notices = core.notices();
		assert.ok(notices.includes("The model used its whole output limit on reasoning and gave no answer. Asking it to continue with medium thinking."), notices.join("\n"));
		// The step-down is the harness's own: a front end must not keep it as the user's level.
		const changes = () => core.lines.filter((line) => line.type === "thinking_level_changed").map((line) => [line.level, line.automatic === true]);
		assert.deepEqual(changes(), [["medium", true]]);
		// Economy mode is opt-in: nothing about a budget, a step-down for cost or the economy message reaches the user or the model.
		const everything = [...notices, ...seen.map((request) => JSON.stringify(request.messages))].join("\n");
		assert.doesNotMatch(everything, /economy|budget you set|Routine tool steps|\[cost-governor\]/i);

		// The goal's spend baseline is the spend before it began, on every snapshot across the restart, and the goal was not stopped at its ceiling.
		const states = goalStates(box);
		assert.deepEqual([...new Set(states.map((state) => state.spendBaseline))], [expected.before]);
		assert.equal(states.at(-1).status, "achieved");
		assert.ok(states.every((state) => state.status !== "blocked"), "the goal never blocked");
		assert.ok(!notices.some((line) => /ceiling|stalled|blocked|could not/i.test(line)), notices.join("\n"));
		const costs = sessionLines(box).filter((entry) => entry.type === "message" && entry.message.role === "assistant").map((entry) => entry.message.usage.cost.total);
		const sessionSpend = costs.reduce((sum, cost) => sum + cost, 0);
		assert.ok(sessionSpend > CEILING, `the whole session spent ${sessionSpend}, past the goal ceiling of ${CEILING}`);
		assert.ok(sessionSpend - expected.before < CEILING, "the goal itself stayed under its ceiling");
		assert.ok(Math.abs(costs.slice(0, 1)[0] - expected.before) < 1e-9);

		// The next human turn starts from the user's own level again.
		const turn = seen.length;
		await core.ask({ type: "prompt", message: "thanks" });
		await core.next((line) => line.type === "agent_settled" && core.lines.indexOf(line) > core.lines.length - 40 && seen.length > turn, "the human turn settled", { from });
		assert.equal(seen[turn].reasoning_effort, "high", "the human turn thinks at the user's level");
		assert.equal((await core.ask({ type: "get_state" })).data.thinkingLevel, "high");
		assert.deepEqual(changes(), [["medium", true], ["high", true]], "the restore is automatic too");
		// The user's own choice is announced without the mark.
		await core.ask({ type: "set_thinking_level", level: "low" });
		assert.deepEqual(changes().at(-1), ["low", false]);
	} finally {
		core.child.kill("SIGKILL");
		await core.exited;
	}
});

for (const tracked of [false, true]) test(`${tracked ? 'goal' : 'ordinary'} preserves both steers and verifies the edited file`, { timeout: 60_000 }, async t => {
	seen.length = 0;
	const box = sandbox();
	const core = new Core(box, 'low');
	const usage = { prompt: 250, completion: 50 };
	t.after(() => core.child.kill('SIGKILL'));
	const first = Promise.withResolvers();
	const gate = Promise.withResolvers();
	const edits = ["Also keep the original in backup.txt.", "Use final instead of ready."];
	const initial = "Make note.txt say ready and run note.test.mjs";
	const verified = "node --test note.test.mjs passed and backup.txt contained draft.";
	let wrote = false, checked = false;
	answer = async (request, index) => {
		if (index === 0) {
			first.resolve();
			await gate.promise;
			return act([["read", { path: "note.txt" }]], usage);
		}
		if (index > 14) { core.child.kill('SIGKILL'); return say('Unexpected loop', usage); }
		const input = JSON.stringify(request.messages);
		if (!wrote && edits.every(e => input.includes(e)) && input.includes('note.test.mjs')) {
			wrote = true;
			return act([["write", { path: "backup.txt", content: "draft\n" }], ["write", { path: "note.txt", content: "final\n" }]], usage);
		}
		if (!wrote) return act([["read", { path: "note.txt" }]], usage);
		if (!checked) {
			checked = true;
			return act([["bash", { command: 'node --test note.test.mjs && cat backup.txt' }]], usage);
		}
		const result = lastToolResult(request);
		if (tracked && result?.name === 'bash') {
			const results = goalStates(box).at(-1).criteria.map(({ id }) => ({ id, evidence: verified }));
			return act([["goal", { action: "complete", results }]], usage);
		}
		if (tracked && result?.name === 'goal' && !/Goal achieved/.test(result.text)) return act([["goal", { action: "complete" }]], usage);
		return say(verified, usage);
	};
	try {
		assert.equal((await core.ask({ type:'prompt', message:(tracked ? '/goal ' : '') + initial })).success, true);
		await first.promise;
		for (const message of edits) assert.equal((await core.ask({ type:'prompt', message, streamingBehavior:'steer' })).success, true);
		gate.resolve();
		await core.next(line => line.type === 'agent_settled', 'steered run settled');
		assert.equal(readFileSync(join(box.cwd, 'backup.txt'),'utf8'), 'draft\n');
		assert.equal(readFileSync(join(box.cwd, 'note.txt'),'utf8'), 'final\n');
		assert.ok(seen.map(lastToolResult).some(r => r?.name === 'bash' && /pass 1/.test(r.text) && /draft/.test(r.text)), modelView());
		if (tracked) {
			const goal = goalStates(box).at(-1);
			assert.deepEqual(goal.criteria.filter(c => /^S/.test(c.id)).map(c => c.text), edits);
			assert.equal(goal.status, 'achieved');
		}
	} finally {
		gate.resolve();
		core.child.kill('SIGKILL');
		await core.exited;
	}
});

test('ordinary session rechecks a claimed README against the actual destination', async () => {
	seen.length = 0;
	const box = sandbox();
	const core = new Core(box, 'low');
	const usage = { prompt: 350, completion: 30 };
	answer = (request, index) => {
		if (index > 8) core.child.kill('SIGKILL');
		if (index && /ENG1.*nonempty README/.test(sinceLastReply(request))) {
			return act([['write', { path:'README.md', content:'# Note\n\nRead the current note with `cat note.txt`.\n' }]], usage);
		}
		if (lastToolResult(request)?.name === 'write') return act([['read', { path:'README.md' }]], usage);
		return say('The README is ready.', usage);
	};
	try {
		await core.ask({type:'prompt', message:'Create README.md with the command to read note.txt.'});
		await core.next(line => line.type === 'agent_settled' && core.lines.filter(x => x.type === 'agent_settled').indexOf(line) >= 1, 'documentation check');
		assert.ok(seen.slice(1).some(req => /ENG1.*nonempty README/.test(sinceLastReply(req))), modelView());
		assert.ok(seen.map(lastToolResult).some(r=>r?.name==='write' && /Successfully wrote/.test(r.text)), modelView());
		assert.match(readFileSync(join(box.cwd, 'README.md'), 'utf8'), /cat note.txt/);
		assert.equal(execFileSync('cat', ['note.txt'], { cwd:box.cwd, encoding:'utf8' }), 'draft\n');
	} finally {
		core.child.kill('SIGKILL');
		await core.exited;
	}
});

test("a fresh coding session rechecks a duplicated rule before returning the module", async () => {
	seen.length = 0;
	const box = sandbox();
	const core = new Core(box, "low");
	const usage = { prompt: 300, completion: 60 };
	const original = "export function price(n){return n>=3?0:8}\nexport function estimate(n){return n>=3?0:8}";
	const corrected = "export function price(n){return n>=3?0:8}\nexport function estimate(n){return price(n)}";
	answer = (req, index) => {
		if (index > 3) core.child.kill("SIGKILL");
		const review = sinceLastReply(req);
		const ready = index && /ENG1.*price.*estimate/.test(review) && /TXT3.*source/.test(review);
		return say(ready ? corrected : "```js\n" + original + "\n```", usage);
	};
	try {
		await core.ask({ type: "prompt", message: "Return only the complete contents of prices.mjs. Simplify these functions.\n" + original });
		const first = await core.next(line => line.type === "agent_settled", "first answer");
		await core.next(line => line.type === "agent_settled", "policy correction", { from: core.lines.indexOf(first) + 1 });
		assert.equal(seen.length, 2);
		const messages = sessionLines(box).filter(row => row.message?.role === "assistant");
		const delivered = messages.at(-1).message.content.find(part => part.type === "text").text;
		assert.equal(delivered, corrected);
		// Only execute the exact fixture asserted above.
		const module = await import("data:text/javascript," + encodeURIComponent(delivered));
		for (const fn of [module.price, module.estimate]) assert.deepEqual([2, 3, 4].map(fn), [8, 0, 0]);
	} finally {
		core.child.kill("SIGKILL");
		await core.exited;
	}
});
