// Main-session moment notes ride on tool results without changing the existing
// todo/drift/caution reminders. Offline and deterministic.
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

const root = path.resolve(import.meta.dirname, "..");
const home = fs.mkdtempSync(path.join(os.tmpdir(), "pi-reminders-moments-"));
const previousHome = os.homedir;
os.homedir = () => home;
syncBuiltinESMExports();
delete process.env.PI_SUBAGENT_CHILD;
const { default: reminders, isMutatingToolResult } = await import(pathToFileURL(path.join(root, "agent/extensions/reminders.ts")));

test("discarding shell output or merging file descriptors does not count as a mutation", () => {
	for (const command of [
		"ls -R x 2>/dev/null", "printf '%s' x | wc -c *.html 2>/dev/null",
		"ls >/dev/null", "ls &>/dev/null", "ls >>/dev/null", "ls 1> /dev/null",
		"ls >'/dev/null'", "ls 2>&1",
	]) assert.equal(isMutatingToolResult("bash", { command }), false, command);
	for (const command of [
		"ls >file", "ls 2>err.log", "ls &>combined.log", "ls >>file",
		"ls >/dev/null 2>err.log", "ls >/dev/null.log", "rm file 2>/dev/null",
	]) assert.equal(isMutatingToolResult("bash", { command }), true, command);
});

test.after(() => {
	os.homedir = previousHome;
	syncBuiltinESMExports();
	fs.rmSync(home, { recursive: true, force: true });
});

function fixture(sid) {
	const hooks = new Map();
	const sent = [];
	const ctx = {
		cwd: home,
		sessionManager: {
			getSessionId: () => sid,
			getBranch: () => [],
			getEntries: () => [],
		},
		ui: { notify() {} },
	};
	reminders({
		on(name, handler) { hooks.set(name, [...(hooks.get(name) ?? []), handler]); },
		registerCommand() {},
		getActiveTools: () => [],
		sendMessage(message, options) {
			if (options?.canDeliver?.() === false) return;
			sent.push({ message, options });
		},
	});
	const emit = async (name, event = {}) => {
		let result;
		for (const hook of hooks.get(name) ?? []) result = (await hook(event, ctx)) ?? result;
		return result;
	};
	const call = async (toolName, input, content = []) => {
		await emit("tool_call", { toolName, toolCallId: `${toolName}-${Math.random()}`, input });
		return emit("tool_result", {
			toolName, toolCallId: `${toolName}-${Math.random()}`, input, isError: false, content,
		});
	};
	return { ctx, emit, call, sent };
}

test("the main session gets a moment note on the tool result and keeps its other reminders", async () => {
	const { call, emit, sent } = fixture("main-moments");
	await emit("session_start", { reason: "new" });
	const start = await emit("before_agent_start", { prompt: "Add the retry budget to the client." });
	assert.equal(start, undefined, "no todo/drift reminder is due, so the prompt starts with no message");
	const edit = await call("write", { path: "src/client.ts" }, [{ type: "text", text: "written" }]);
	const note = edit?.content?.map((part) => part.text).join("\n");
	assert.match(note, /\[moment\] First edit in this task/, "the note is appended to the tool result");
	assert.doesNotMatch(note, /For the task you were given/, "the main session keeps the main wording");
	assert.equal(sent.length, 0, "the moment note starts no turn and queues no message");

	const plain = await call("read", { path: "src/other.ts" }, [{ type: "text", text: "content" }]);
	assert.equal(plain, undefined, "an ordinary look-up with no moment due is unchanged");

	// A new prompt resets the per-prompt moment state.
	await emit("before_agent_start", { prompt: "Now update the parser." });
	const second = await call("write", { path: "src/parser.ts" }, []);
	assert.match(second?.content?.map((part) => part.text).join("\n") ?? "", /First edit in this task/, "the next prompt asks the first-edit question again");
});

test("main-session spacing and batching work through the extension", async () => {
	const { call, emit, sent } = fixture("main-moments-spacing");
	await emit("session_start", { reason: "new" });
	await emit("before_agent_start", { prompt: "Tidy the build." });
	const first = await call("write", { path: "src/build.ts" }, []);
	assert.match(first?.content?.map((part) => part.text).join("\n") ?? "", /First edit/);
	const deleteMove = await call("bash", { command: "rm -rf dist" }, []);
	assert.equal(deleteMove, undefined, "the second moment waits six steps");
	let delivered;
	for (let i = 0; i < 5; i++) {
		const out = await call("todo", { action: "list" }, []);
		delivered = out?.content?.map((part) => part.text).join("\n") ?? delivered;
	}
	assert.match(delivered ?? "", /Delete\/move/, "the queued moment lands once the gap is met");
	assert.equal(sent.length, 0, "no steering message was queued");
});

test("four single look-ups get one batching note in the main session", async () => {
	const { call, emit } = fixture("main-moments-batch");
	await emit("session_start", { reason: "new" });
	await emit("before_agent_start", { prompt: "Find where the flag is read." });
	let note;
	for (let i = 0; i < 4; i++) {
		const out = await call("read", { path: `src/f${i}.ts` }, []);
		note = out?.content?.map((part) => part.text).join("\n");
	}
	assert.equal(note, "Batch these: several look-ups can go in one step.");
});

test("a parallel read batch is not four single look-ups in the main session", async () => {
	const { emit } = fixture("main-moments-parallel");
	await emit("session_start", { reason: "new" });
	await emit("before_agent_start", { prompt: "Read the four entry files." });
	// All calls are announced before any result, as the agent loop does for a parallel batch.
	for (let i = 0; i < 4; i++) {
		await emit("tool_call", { toolName: "read", toolCallId: `p${i}`, input: { path: `src/e${i}.ts` } });
	}
	let note;
	for (let i = 0; i < 4; i++) {
		const out = await emit("tool_result", {
			toolName: "read", toolCallId: `p${i}`, input: { path: `src/e${i}.ts` }, isError: false, content: [],
		});
		note = out?.content?.map((part) => part.text).join("\n") ?? note;
	}
	assert.equal(note, undefined, "the parallel batch earns no batching note");
});
