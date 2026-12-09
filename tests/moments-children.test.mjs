// Moment reminders: the pure per-prompt machine, and the child-worker path.
// Offline and deterministic; no provider, timer or child inference.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

const root = path.resolve(import.meta.dirname, "..");
const home = fs.mkdtempSync(path.join(os.tmpdir(), "pi-moments-child-"));
const previousHome = process.env.HOME;
process.env.HOME = home;
const { default: reminders } = await import(pathToFileURL(path.join(root, "agent/extensions/reminders.ts")));
const {
	BATCH_NOTE,
	MOMENT_MAX_PER_PROMPT,
	MOMENT_QUESTIONS,
	createMomentsState,
	momentNote,
	noteToolCall,
	observeMoment,
	resetMoments,
} = await import(pathToFileURL(path.join(root, "agent/extensions/lib/moments.ts")));

test.after(() => {
	if (previousHome === undefined) delete process.env.HOME;
	else process.env.HOME = previousHome;
	delete process.env.PI_SUBAGENT_CHILD;
	fs.rmSync(home, { recursive: true, force: true });
});

/** One completed call: announce it, then record its result. */
function call(st, toolName, input, isError = false) {
	noteToolCall(st);
	return observeMoment(st, { toolName, input, isError });
}

/** Advance until a queued moment becomes eligible (spacing is 6 steps). */
function nextNote(st, limit = 8) {
	for (let i = 0; i < limit; i++) {
		const note = call(st, "todo");
		if (note) return note;
	}
	return undefined;
}

test("every moment asks its own short question", () => {
	const question = (key) => momentNote(key, false);
	{
		const st = createMomentsState();
		assert.equal(call(st, "write", { path: "src/app.ts" }), question("first-edit"));
	}
	{
		const st = createMomentsState();
		assert.equal(call(st, "bash", { command: "rm -rf dist" }), question("delete-move"));
	}
	{
		const st = createMomentsState();
		assert.equal(call(st, "bash", { command: "git push origin main" }), question("ship"));
	}
	{
		const st = createMomentsState();
		assert.equal(call(st, "bash", { command: "npm install left-pad" }), question("dependency-install"));
	}
	{
		const st = createMomentsState();
		call(st, "write", { path: "src/app.ts" });
		assert.equal(call(st, "bash", { command: "npm test" }), undefined, "the second note waits for the 6-step gap");
		assert.equal(nextNote(st), question("test-after-edit"));
	}
	{
		const st = createMomentsState();
		call(st, "write", { path: "src/App.tsx" });
		assert.equal(nextNote(st), question("style-file"), "a markup edit after the first-edit note asks about the rendered page");
	}
	{
		const st = createMomentsState();
		call(st, "write", { path: "src/server/auth.ts" });
		assert.equal(nextNote(st), question("server-file"));
	}
	for (const text of Object.values(MOMENT_QUESTIONS)) {
		assert.ok(text.length < 160, `question under 160 chars: ${text}`);
		assert.match(text, /\?$/, `question ends with a question mark: ${text}`);
	}
	assert.ok(momentNote("ship", true).includes("For the task you were given: "), "a child note names the task it was given");
});

test("two moment notes stay at least six steps apart", () => {
	const st = createMomentsState();
	assert.ok(call(st, "write", { path: "src/app.ts" }), "first edit fires at step 1");
	assert.equal(call(st, "bash", { command: "git push" }), undefined, "step 2 is too close");
	for (let step = 3; step <= 6; step++) assert.equal(call(st, "todo"), undefined, `step ${step} is still too close`);
	assert.equal(call(st, "todo"), momentNote("ship", false), "the queued note lands at step 7");
});

test("a prompt keeps at most five moment notes", () => {
	const st = createMomentsState();
	const notes = [];
	const record = (note) => { if (note && note !== BATCH_NOTE) notes.push(note); };
	record(call(st, "write", { path: "src/a.ts" }));
	record(call(st, "bash", { command: "rm stale.log" })); record(nextNote(st));
	record(call(st, "bash", { command: "git push" })); record(nextNote(st));
	record(call(st, "bash", { command: "npm install left-pad" })); record(nextNote(st));
	record(call(st, "write", { path: "src/b.css" })); record(nextNote(st));
	record(call(st, "write", { path: "src/server.ts" })); record(nextNote(st));
	record(call(st, "bash", { command: "npm test" })); record(nextNote(st));
	assert.equal(notes.length, MOMENT_MAX_PER_PROMPT, "the sixth moment is dropped, not delivered");
});

test("a new prompt resets every moment", () => {
	const st = createMomentsState();
	assert.ok(call(st, "write", { path: "src/app.ts" }));
	assert.equal(call(st, "write", { path: "src/other.ts" }), undefined, "a second edit in the same prompt is not the first edit");
	resetMoments(st);
	assert.equal(st.step, 0);
	assert.equal(st.used, 0);
	assert.ok(call(st, "write", { path: "src/other.ts" }), "the next prompt asks the first-edit question again, at once");
});

test("four single look-ups earn one batching note, then twenty quiet steps", () => {
	const st = createMomentsState();
	for (let i = 1; i <= 3; i++) assert.equal(call(st, "read", { path: `f${i}.ts` }), undefined, `look-up ${i} is silent`);
	assert.equal(call(st, "read", { path: "f4.ts" }), BATCH_NOTE, "the fourth look-up gets the batching note");
	for (let step = 5; step <= 24; step++) {
		assert.equal(call(st, "read", { path: "quiet.ts" }), undefined, `step ${step} stays quiet`);
	}
	assert.equal(call(st, "read", { path: "after.ts" }), BATCH_NOTE, "the note returns after the quiet window");
});

test("parallel calls never count as single look-ups", () => {
	const st = createMomentsState();
	for (let i = 0; i < 4; i++) noteToolCall(st);
	for (let i = 0; i < 4; i++) assert.equal(observeMoment(st, { toolName: "read", input: { path: "a.ts" } }), undefined, "a parallel batch is not four single look-ups");
	for (let i = 1; i <= 3; i++) assert.equal(call(st, "read", { path: "b.ts" }), undefined);
	assert.equal(call(st, "read", { path: "b.ts" }), BATCH_NOTE, "a genuine sequential run still counts");
});

test("a moment never shares a call with the batching note", () => {
	const st = createMomentsState();
	assert.ok(call(st, "write", { path: "src/app.ts" }), "step 1: first edit");
	call(st, "bash", { command: "rm stale.log" }); // queued at step 2, blocked by spacing
	assert.equal(call(st, "todo"), undefined, "step 3 is still too close");
	for (let i = 0; i < 3; i++) assert.equal(call(st, "read", { path: "x.ts" }), undefined, "look-ups 1-3");
	const together = call(st, "read", { path: "y.ts" }); // fourth look-up AND the moment's step
	assert.equal(together, momentNote("delete-move", false), "the moment takes the call");
	assert.equal(call(st, "read", { path: "z.ts" }), BATCH_NOTE, "batching waits for the next call");
});

test("a child worker gets moment notes at tool calls and no reminder machinery", async () => {
	process.env.PI_SUBAGENT_CHILD = "1";
	const hooks = new Map();
	const piCalls = [];
	const pi = {
		on(name, handler) {
			piCalls.push(name);
			hooks.set(name, [...(hooks.get(name) ?? []), handler]);
		},
		registerTool() {},
		registerCommand() {},
	};
	reminders(pi);
	const emit = async (name, event, ctx) => {
		let result;
		for (const hook of hooks.get(name) ?? []) result = (await hook(event, ctx)) ?? result;
		return result;
	};
	const ctx = { cwd: home, sessionManager: { getSessionId: () => "child-moments", getBranch: () => [], getEntries: () => [] }, ui: { notify() {} } };
	assert.equal(await emit("before_agent_start", { prompt: "Fix the failing parser test." }, ctx), undefined, "the child reset starts no message");
	await emit("input", { source: "user", text: "Fix the failing parser test." }, ctx);
	const edit = await emit("tool_call", { toolName: "write", toolCallId: "c1", input: { path: "src/parser.ts" } }, ctx);
	assert.equal(edit, undefined, "a tool call starts no turn");
	const result = await emit("tool_result", { toolName: "write", toolCallId: "c1", input: { path: "src/parser.ts" }, isError: false, content: [{ type: "text", text: "ok" }] }, ctx);
	const text = result?.content?.map((part) => part.text).join("\n");
	assert.match(text, /For the task you were given: First edit in this task/, "the child note is worded about its task");
	assert.equal(hooks.has("turn_end"), false, "no timer or continuation path");
	assert.equal(hooks.has("message_update"), false, "no steering path");
	assert.equal(hooks.has("session_shutdown"), false, "no reminder state path");
	// Four single look-ups still earn the batching note, and nothing else.
	let batch;
	for (let i = 0; i < 4; i++) {
		await emit("tool_call", { toolName: "read", toolCallId: `r${i}`, input: { path: "a.ts" } }, ctx);
		const out = await emit("tool_result", { toolName: "read", toolCallId: `r${i}`, input: { path: "a.ts" }, isError: false, content: [] }, ctx);
		batch = out?.content?.map((part) => part.text).join("\n");
	}
	assert.equal(batch, BATCH_NOTE);
});

test("a Remotion film source is not a page to look at at phone and desktop widths", () => {
	const film = fs.mkdtempSync(path.join(os.tmpdir(), "pi-moments-film-"));
	try {
		fs.mkdirSync(path.join(film, "src"));
		fs.writeFileSync(path.join(film, "remotion.config.ts"), "export {};\n");
		// The first-edit note comes first and the next waits out the gap: drain the notes and see whether the page question is among them.
		const asked = (input) => {
			const st = createMomentsState();
			call(st, "write", input);
			const notes = [nextNote(st), nextNote(st)];
			return notes.includes(momentNote("style-file", false));
		};
		assert.equal(asked({ path: path.join(film, "src", "Scene.tsx"), content: "export const A = () => <div/>;" }), false, "inside a Remotion project");
		assert.equal(asked({ path: path.join(film, "src", "style.css"), content: "a{}" }), false, "a stylesheet of the film");
		assert.equal(asked({ path: "/nonexistent-film/Scene.tsx", content: "import { AbsoluteFill } from \"remotion\";" }), false, "imports remotion");
		assert.equal(asked({ path: "/nonexistent-site/App.tsx", content: "export const A = () => <div/>;" }), true, "a plain page component still asks");
	} finally {
		fs.rmSync(film, { recursive: true, force: true });
	}
});
