import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { clampThinkingLevel } from '@yunuspi/ai';

const root = path.resolve(import.meta.dirname, '..');
const lib = await import(pathToFileURL(path.join(root, 'agent/extensions/lib/context-governor.ts')).href);
const extensionUrl = pathToFileURL(path.join(root, 'agent/extensions/cost-governor.ts')).href;
const { estimateMessagesTokens, estimateMessageTokens, messageKey, createFold, applyFold, buildDigest, capText, chooseCutoff } = lib;

let seq = 0;
const stamp = () => Date.UTC(2026, 9, 17, 12, 0, seq++);
const user = (text, extra = {}) => ({ role: 'user', content: [{ type: 'text', text }], timestamp: stamp(), ...extra });
const assistant = (text, calls = [], extra = {}) => ({
	role: 'assistant',
	content: [
		...(text ? [{ type: 'text', text }] : []),
		...(calls.length ? [{ type: 'toolCall', id: `call-${seq++}`, name: calls[0].name, arguments: calls[0].arguments }] : []),
	],
	timestamp: stamp(),
	...extra,
});
const toolResult = (id, text, extra = {}) => ({ role: 'toolResult', toolCallId: id, content: [{ type: 'text', text }], timestamp: stamp(), ...extra });

function syntheticConversation(cycles = 24) {
	const messages = [user('Build the feature, verify it, and do not regress the existing CLI.')];
	const earlyEdit = `early-edit-${seq++}`;
	messages.push({
		role: 'assistant',
		content: [{ type: 'toolCall', id: earlyEdit, name: 'write', arguments: { path: '/repo/src/early.py', content: 'print(1)\n' } }],
		timestamp: stamp(),
	});
	messages.push(toolResult(earlyEdit, 'Wrote /repo/src/early.py'));
	for (let i = 0; i < cycles; i++) {
		const callId = `tool-${i}`;
		const command = i % 5 === 0 ? `cd /repo && python3 -m pytest tests/test_${i}.py -q` : `cd /repo && sed -n '${i},${i + 80}p' src/module_${i}.py`;
		messages.push({
			role: 'assistant',
			content: [
				{ type: 'text', text: i % 3 === 0 ? `Inspect module ${i} before editing.` : '' },
				{ type: 'toolCall', id: callId, name: 'bash', arguments: { command } },
			].filter(Boolean),
			timestamp: stamp(),
		});
		const output = i % 7 === 0
			? `FAILED tests/test_${i}.py::test_case\nAssertionError: expected 3, got ${i}\n42 passed, 1 failed in 0.31s`
			: `def function_${i}():\n    return ${i}\n${'payload '.repeat(180)}`;
		messages.push(toolResult(callId, output));
	}
	messages.push(user('Now fix the failing test and run the focused suite.'));
	const editCall = `edit-${seq++}`;
	messages.push({
		role: 'assistant',
		content: [
			{ type: 'thinking', thinking: 'Need to adjust the expected value; keep the public API stable.' },
			{ type: 'toolCall', id: editCall, name: 'edit', arguments: { path: '/repo/src/module_0.py', edits: [{ oldText: 'return 0', newText: 'return 3' }] } },
		],
		timestamp: stamp(),
	});
	messages.push(toolResult(editCall, 'Successfully replaced 1 block(s) in /repo/src/module_0.py'));
	messages.push(user('Continue with the remaining verification, then report the exact commands and results.'));
	return messages;
}

test('fold keeps a recent tail, a current user message and a deterministic digest', () => {
	const messages = syntheticConversation();
	const before = estimateMessagesTokens(messages);
	const result = createFold(messages, { budgetTokens: 8000, keepRecentTokens: 1800, digestTokens: 500 });
	assert.ok(result, 'a conversation above budget must fold');
	assert.ok(result.messages.length < messages.length);
	assert.ok(estimateMessagesTokens(result.messages) < before);
	assert.equal(result.messages[0].customType, 'context-fold');
	assert.match(result.messages[0].content, /context-fold/);
	const lastUser = messages.filter((m) => m.role === 'user').at(-1);
	assert.ok(result.messages.some((m) => m.role === 'user' && JSON.stringify(m.content) === JSON.stringify(lastUser.content)), 'the latest user request is never folded away');
	const applied = applyFold(messages, result.fold);
	assert.ok(applied, 'the cutoff survives an unchanged history');
	assert.equal(applied[0].content, result.messages[0].content, 'digest is stable across projection');
	const again = createFold(messages, { budgetTokens: 8000, keepRecentTokens: 1800, digestTokens: 500 });
	assert.equal(again.fold.digest, result.fold.digest, 'same folded prefix produces the same digest');
	assert.equal(again.fold.cutoffKey, result.fold.cutoffKey);
});

test('fold boundary never orphans a tool result from its assistant call', () => {
	const messages = syntheticConversation();
	for (const keep of [200, 500, 900, 1400, 2200]) {
		const result = createFold(messages, { budgetTokens: 7000, keepRecentTokens: keep, digestTokens: 500 });
		if (!result) continue;
		const kept = applyFold(messages, result.fold);
		assert.ok(kept);
		// The first substantive kept message may be the current user; after that
		// no tool result may appear without the assistant call immediately before it.
		const tail = kept.slice(1).filter((m) => m.role !== 'custom');
		for (let i = 0; i < tail.length; i++) {
			if (tail[i].role !== 'toolResult') continue;
			const previous = tail[i - 1];
			const hasCallBefore = previous && (
				previous.role === 'assistant' ||
				(previous.role === 'toolResult' && tail.slice(0, i).some((m) => m.role === 'assistant'))
			);
			assert.ok(hasCallBefore, `tool result at ${i} has no assistant/tool carrier`);
		}
	}
});

test('digest carries files, commands, verification and errors without dumping payloads', () => {
	const messages = syntheticConversation();
	const result = createFold(messages, { budgetTokens: 4000, keepRecentTokens: 800, digestTokens: 500 });
	assert.ok(result);
	const digest = result.fold.digest;
	assert.match(digest, /src\/early\.py/);
	assert.match(digest, /src\/module_\d+\.py/);
	assert.match(digest, /pytest/);
	assert.match(digest, /AssertionError|failed/i);
	assert.ok(digest.length <= 3200, 'digest stays bounded');
	assert.doesNotMatch(digest, /payload payload payload payload payload/, 'raw tool payloads are not copied into the digest');
});

test('fold accounting excludes the verbatim current user message', () => {
	const messages = syntheticConversation();
	const result = createFold(messages, { budgetTokens: 6000, keepRecentTokens: 1600, digestTokens: 500 });
	assert.ok(result);
	const viewTokens = estimateMessagesTokens(result.messages);
	const digestTokens = estimateMessageTokens(result.messages[0]);
	assert.ok(result.fold.keptTokens >= viewTokens - 1 && result.fold.keptTokens <= viewTokens + digestTokens, 'kept token accounting is a bound, not a double count');
});

test('capText keeps both ends, names the spill and leaves short text alone', () => {
	const text = `${'HEAD '.repeat(400)}MIDDLE${' TAIL'.repeat(400)}`;
	const marker = '\n[full output: /tmp/full.txt]\n';
	const capped = capText(text, 1200, marker);
	assert.equal(capped.capped, true);
	assert.ok(capped.text.length <= 1200 + marker.length);
	assert.ok(capped.text.startsWith('HEAD'));
	assert.ok(capped.text.trimEnd().endsWith('TAIL'));
	assert.match(capped.text, /full output/);
	const short = capText('small', 1200, marker);
	assert.equal(short.capped, false);
	assert.equal(short.text, 'small');
});

function largeConversation(cycles = 140, chars = 4000) {
	const messages = [user('Inspect the codebase and report the blocking issue.')];
	for (let i = 0; i < cycles; i++) {
		const callId = `large-${i}`;
		messages.push({
			role: 'assistant',
			content: [{ type: 'toolCall', id: callId, name: 'bash', arguments: { command: `sed -n '1,120p' src/large_${i}.js` } }],
			timestamp: stamp(),
		});
		messages.push(toolResult(callId, `file ${i}\n${'payload '.repeat(Math.ceil(chars / 8))}`));
	}
	messages.push(user('Continue with the fix.'));
	return messages;
}

// `route` stands in for the core: it clamps a level the model lacks and reports a change only when the level moved.
function fakePi(route) {
	const hooks = new Map();
	const commands = new Map();
	const entries = [];
	const tools = new Map();
	const sets = [];
	const setOptions = [];
	let thinking = 'max';
	const pi = {
		on(event, handler) {
			if (!hooks.has(event)) hooks.set(event, []);
			hooks.get(event).push(handler);
		},
		registerTool(definition) { tools.set(definition.name, definition); },
		registerCommand(name, options) { commands.set(name, options); },
		appendEntry(type, data) { entries.push({ type, data }); },
		getThinkingLevel() { return thinking; },
		setThinkingLevel(level, options) {
			sets.push(level);
			setOptions.push(options);
			const previous = thinking;
			thinking = route ? clampThinkingLevel(route.model, level) : level;
			if (route && thinking === previous) return;
			for (const handler of hooks.get('thinking_level_select') ?? []) handler({ type: 'thinking_level_select', level: thinking, previousLevel: previous });
		},
	};
	return { pi, hooks, commands, entries, tools, sets, setOptions, thinking: () => thinking };
}

function fakeCtx(overrides = {}) {
	const notifications = [];
	return {
		hasUI: true,
		ui: { notify: (text, kind) => notifications.push({ text, kind }) },
		model: { provider: 'deepseek', id: 'deepseek-flash', reasoning: true, thinkingLevelMap: { max: 'max' }, contextWindow: 1_000_000, maxTokens: 384_000, input: ['text'] },
		sessionManager: { getSessionId: () => 'synthetic-session', getBranch: () => [] },
		cwd: process.cwd(),
		notifications,
		...overrides,
	};
}

test('extension folds on context, caps large bash results, reports spend and restores it', async () => {
	const saved = { ...process.env };
	const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-cost-governor-'));
	process.env.PI_CONTEXT_BUDGET = '8000';
	process.env.PI_CONTEXT_KEEP = '2000';
	process.env.PI_TOOL_RESULT_MAX = '1000';
	process.env.PI_COST_BUDGET_USD = 'off';
	process.env.PI_CODING_AGENT_DIR = temp;
	try {
		const { default: register } = await import(extensionUrl);
		const { pi, hooks, commands, entries } = fakePi();
		register(pi);
		const ctx = fakeCtx();
		hooks.get('session_start').forEach((handler) => handler({ type: 'session_start' }, ctx));
		assert.ok(commands.has('budget'));

		const messages = syntheticConversation();
		const folded = hooks.get('context')[0]({ type: 'context', messages }, ctx);
		assert.ok(folded?.messages);
		assert.equal(folded.messages[0].customType, 'context-fold');
		assert.ok(estimateMessagesTokens(folded.messages) < estimateMessagesTokens(messages));
		assert.ok(entries.some((entry) => entry.type === 'context-fold-v1'));
		const stable = hooks.get('context')[0]({ type: 'context', messages }, ctx);
		assert.equal(stable.messages[0].content, folded.messages[0].content);
		// Append enough material to force a second fold; the hook must wrap the
		// array in {messages} on that path too, not return a bare array.
		const extra = [];
		for (let i = 0; i < 48; i++) {
			const callId = `late-${i}`;
			extra.push({ role: 'assistant', content: [{ type: 'toolCall', id: callId, name: 'bash', arguments: { command: `echo ${i} && sed -n '1,100p' src/late_${i}.py` } }], timestamp: 1_800_000 + i * 3 });
			extra.push({ role: 'toolResult', toolCallId: callId, content: [{ type: 'text', text: `late payload ${i} ${'z'.repeat(900)}` }], timestamp: 1_800_001 + i * 3 });
		}
		const refolded = hooks.get('context')[0]({ type: 'context', messages: [...messages, ...extra] }, ctx);
		assert.ok(refolded?.messages, 'a second fold returns the wrapped message array');
		assert.equal(refolded.messages[0].customType, 'context-fold');
		assert.ok(entries.filter((entry) => entry.type === 'context-fold-v1').length >= 2, 'the second fold is persisted');

		const long = `line ${'x'.repeat(40)}\n`.repeat(300);
		const capResult = await hooks.get('tool_result')[0]({
			type: 'tool_result', toolName: 'bash', toolCallId: 'c1', input: { command: 'cat huge.log' },
			content: [{ type: 'text', text: long }], isError: false, details: {},
		}, ctx);
		assert.ok(capResult?.content?.[0]?.text.length < long.length);
		assert.match(capResult.content[0].text, /context governor/);
		const spillRoot = path.join(temp, 'context-spill', 'synthetic-session');
		assert.ok(fs.existsSync(spillRoot), 'a spill directory is created');
		assert.ok(fs.readdirSync(spillRoot).length >= 1, 'the full result is retained');
		const longRead = 'header\n' + 'long path line\n'.repeat(2000) + 'footer';
		const readEvent = { type: 'tool_result', toolName: 'read', toolCallId: 'r1', content: [{type:'text',text:longRead}] };
		const read = await hooks.get('tool_result')[0](readEvent, ctx);
		const [keptLines, note] = read.content[0].text.split('\n\n[');
		assert.ok(read.content[0].text.length < longRead.length);
		assert.ok(keptLines.startsWith('header\nlong path line\n') && keptLines.endsWith('long path line'), 'whole lines from the top, nothing from the end');
		const shown = keptLines.split('\n').length;
		assert.equal(note, `Showing lines 1-${shown} of 2002; the rest of this read was left out to keep the context small. Use offset=${shown + 1} to continue.]`);
		const later = await hooks.get('tool_result')[0]({ ...readEvent, input: { path: 'big.txt', offset: 501 }, content: [{ type: 'text', text: `${longRead}\n\n[Showing lines 501-2502 of 9000. Use offset=2503 to continue.]` }] }, ctx);
		const laterShown = later.content[0].text.split('\n\n[')[0].split('\n').length;
		assert.match(later.content[0].text, new RegExp(`\\[Showing lines 501-${500 + laterShown} of 9000; [^\\]]* Use offset=${501 + laterShown} to continue\\.\\]$`), 'a later range continues from its own first line and replaces the tool\'s own note');
		const oneLine = 'x'.repeat(longRead.length);
		const flat = await hooks.get('tool_result')[0]({ ...readEvent, content: [{ type: 'text', text: oneLine }] }, ctx);
		assert.match(flat.content[0].text, /^x+\n\n\[\.\.\. context governor/, 'a read with no line inside the budget is cut like any other text');
		assert.ok(fs.readdirSync(spillRoot).some(name => fs.readFileSync(path.join(spillRoot,name),'utf8') === oneLine));
		const image = { type: 'image', data: 'mock', mimeType: 'image/png' };
		assert.equal(await hooks.get('tool_result')[0]({...readEvent,content:[...readEvent.content,image]}, ctx), undefined);

		const short = await hooks.get('tool_result')[0]({
			type: 'tool_result', toolName: 'bash', toolCallId: 'c2', input: { command: 'true' },
			content: [{ type: 'text', text: 'ok' }], isError: false, details: {},
		}, ctx);
		assert.equal(short, undefined);

		hooks.get('message_end')[0]({ message: { role: 'assistant', usage: { input: 5000, output: 700, cacheRead: 120_000, cacheWrite: 0, reasoning: 80, cost: { input: 0.001, output: 0.0004, cacheRead: 0.0003, total: 0.0017 } } } }, ctx);
		await commands.get('budget').handler('', ctx);
		const report = ctx.notifications.at(-1)?.text ?? '';
		assert.match(report, /Cost governor/);
		assert.match(report, /cache read/);
		assert.match(report, /folds [12]/);
		assert.match(report, /\$0\.0017/);

		// A fresh process-like restore sees the same spend from the branch.
		const branch = [{ type: 'message', message: { role: 'assistant', usage: { input: 5000, output: 700, cacheRead: 120_000, cacheWrite: 0, reasoning: 80, cost: { input: 0.001, output: 0.0004, cacheRead: 0.0003, total: 0.0017 } } } }];
		const restoredCtx = fakeCtx({ sessionManager: { getSessionId: () => 'synthetic-session', getBranch: () => branch } });
		hooks.get('session_start').forEach((handler) => handler({ type: 'session_start' }, restoredCtx));
		await commands.get('budget').handler('', restoredCtx);
		assert.match(restoredCtx.notifications.at(-1)?.text ?? '', /\$0\.0017/);
	} finally {
		for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
		Object.assign(process.env, saved);
		fs.rmSync(temp, { recursive: true, force: true });
	}
});

test('soft budget turns on economy mode, adds one concise notice and tightens caps', async () => {
	const saved = { ...process.env };
	const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-cost-governor-'));
	process.env.PI_COST_BUDGET_USD = '0.001';
	process.env.PI_CONTEXT_BUDGET = '8000';
	process.env.PI_CONTEXT_KEEP = '2000';
	process.env.PI_TOOL_RESULT_MAX = '4000';
	process.env.PI_CODING_AGENT_DIR = temp;
	try {
		const { default: register } = await import(extensionUrl);
		const { pi, hooks } = fakePi();
		register(pi);
		const ctx = fakeCtx();
		hooks.get('session_start').forEach((handler) => handler({ type: 'session_start' }, ctx));
		hooks.get('message_end')[0]({ message: { role: 'assistant', usage: { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0, reasoning: 0, cost: { total: 0.002 } } } }, ctx);
		assert.match(ctx.notifications.at(-1)?.text ?? '', /past the .* budget you set/);
		assert.doesNotMatch(ctx.notifications.at(-1)?.text ?? '', /stop|wrap/i, 'the toast never reads like a stop');
		const messages = syntheticConversation();
		const folded = hooks.get('context')[0]({ type: 'context', messages }, ctx);
		assert.ok(folded?.messages);
		const notices = folded.messages.filter((m) => m.customType === 'cost-governor-notice');
		assert.equal(notices.length, 1);
		assert.match(notices[0].content, /Continue the task/);
		const long = `line ${'y'.repeat(30)}\n`.repeat(500);
		const cap = await hooks.get('tool_result')[0]({
			type: 'tool_result', toolName: 'bash', toolCallId: 'c3', input: { command: 'cat huge.log' },
			content: [{ type: 'text', text: long }], isError: false, details: {},
		}, ctx);
		assert.ok(cap.content[0].text.length < long.length, 'economy tool cap is lower than the result length');
	} finally {
		for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
		Object.assign(process.env, saved);
		fs.rmSync(temp, { recursive: true, force: true });
	}
});

test('a budget above 100 dollars is honoured as set', async () => {
	const saved = { ...process.env };
	const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-cost-governor-'));
	process.env.PI_COST_BUDGET_USD = '150';
	process.env.PI_CODING_AGENT_DIR = temp;
	try {
		const { default: register } = await import(extensionUrl);
		const { pi, hooks } = fakePi();
		register(pi);
		const ctx = fakeCtx();
		hooks.get('session_start').forEach((handler) => handler({ type: 'session_start' }, ctx));
		const spend = (total) => hooks.get('message_end')[0]({ message: { role: 'assistant', usage: { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0, reasoning: 0, cost: { total } } } }, ctx);
		spend(120);
		assert.equal(ctx.notifications.some((note) => /budget you set/.test(note.text ?? '')), false, '$120 is inside a $150 budget');
		spend(40);
		assert.match(ctx.notifications.at(-1)?.text ?? '', /past the .* budget you set/);
	} finally {
		for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
		Object.assign(process.env, saved);
		fs.rmSync(temp, { recursive: true, force: true });
	}
});

test('a cold resume keeps a history that costs pennies to re-read and folds one that does not', async () => {
	const saved = { ...process.env };
	const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-cost-governor-'));
	process.env.PI_CONTEXT_BUDGET = '100000';
	process.env.PI_COST_BUDGET_USD = 'off';
	process.env.PI_CODING_AGENT_DIR = temp;
	try {
		const { default: register } = await import(extensionUrl);
		const messages = syntheticConversation(220);
		const tokens = estimateMessagesTokens(messages);
		assert.ok(tokens > 60_000 && tokens < 100_000);
		const resumeWith = (input) => {
			const { pi, hooks } = fakePi();
			register(pi);
			const branch = [{ type: 'message', message: { role: 'assistant', usage: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0, reasoning: 0, cost: { total: 0.0001 } } } }];
			const ctx = fakeCtx({ model: { ...fakeCtx().model, cost: { input } }, sessionManager: { getSessionId: () => 'cold-resume', getBranch: () => branch } });
			hooks.get('session_start').forEach((handler) => handler({ type: 'session_start' }, ctx));
			return hooks.get('context')[0]({ type: 'context', messages }, ctx);
		};
		assert.equal(resumeWith(0.3), undefined, `${tokens} tokens at $0.30 per 1M cost under $0.05: kept whole`);
		assert.ok(resumeWith(3)?.messages, `${tokens} tokens at $3 per 1M cost over $0.05: folded`);
	} finally {
		for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
		Object.assign(process.env, saved);
		fs.rmSync(temp, { recursive: true, force: true });
	}
});

test('economy mode is off unless the user sets a budget', async () => {
	const saved = { ...process.env };
	const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-cost-governor-'));
	delete process.env.PI_COST_BUDGET_USD;
	process.env.PI_CODING_AGENT_DIR = temp;
	try {
		const { default: register } = await import(extensionUrl);
		const { pi, hooks, commands } = fakePi();
		register(pi);
		const ctx = fakeCtx();
		hooks.get('session_start').forEach((handler) => handler({ type: 'session_start' }, ctx));
		hooks.get('message_end')[0]({ message: { role: 'assistant', usage: { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0, reasoning: 0, cost: { total: 12 } } } }, ctx);
		assert.equal(ctx.notifications.length, 0, 'spend alone never starts economy mode');
		const folded = hooks.get('context')[0]({ type: 'context', messages: syntheticConversation() }, ctx);
		assert.equal((folded?.messages ?? []).some((m) => m.customType === 'cost-governor-notice'), false);
		await commands.get('budget').handler('', ctx);
		assert.match(ctx.notifications.at(-1).text, /\/ off/);
		assert.doesNotMatch(ctx.notifications.at(-1).text.split('\n')[0], /economy mode/);
		await commands.get('budget').handler('5', ctx);
		hooks.get('message_end')[0]({ message: { role: 'assistant', usage: { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0, reasoning: 0, cost: { total: 1 } } } }, ctx);
		assert.match(ctx.notifications.at(-1).text, /budget you set/, '/budget <usd> turns it on');
	} finally {
		for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
		Object.assign(process.env, saved);
		fs.rmSync(temp, { recursive: true, force: true });
	}
});

test('kill switch leaves the host untouched', async () => {
	const saved = { ...process.env };
	process.env.PI_CONTEXT_GOVERNOR = 'off';
	try {
		const { default: register } = await import(extensionUrl);
		const { pi, hooks, commands } = fakePi();
		register(pi);
		assert.equal(hooks.size, 0);
		assert.equal(commands.size, 0);
	} finally {
		for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
		Object.assign(process.env, saved);
	}
});

test('resume uses the lower first-call budget so a retained prefix is not re-billed whole', async () => {
	const saved = { ...process.env };
	const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-cost-governor-'));
	process.env.PI_CONTEXT_BUDGET = '100000';
	process.env.PI_CONTEXT_KEEP = '20000';
	process.env.PI_COST_BUDGET_USD = 'off';
	process.env.PI_CODING_AGENT_DIR = temp;
	try {
		const { default: register } = await import(extensionUrl);
		const { pi, hooks, entries } = fakePi();
		register(pi);
		const messages = syntheticConversation(220);
		const branch = [{ type: 'message', message: { role: 'assistant', usage: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0, reasoning: 0, cost: { total: 0.0001 } } } }];
		const ctx = fakeCtx({ model: { ...fakeCtx().model, cost: { input: 3 } }, sessionManager: { getSessionId: () => 'resume-session', getBranch: () => branch } });
		hooks.get('session_start').forEach((handler) => handler({ type: 'session_start' }, ctx));
		const first = hooks.get('context')[0]({ type: 'context', messages }, ctx);
		assert.ok(first?.messages, 'a large retained prefix folds on the first call after resume');
		assert.ok(estimateMessagesTokens(first.messages) < 70_000, 'the resume view uses the 60k budget');
		assert.ok(entries.some((entry) => entry.type === 'context-fold-v1'));
		const again = hooks.get('context')[0]({ type: 'context', messages }, ctx);
		assert.equal(again.messages[0].content, first.messages[0].content, 'the resumed fold is stable');
	} finally {
		for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
		Object.assign(process.env, saved);
		fs.rmSync(temp, { recursive: true, force: true });
	}
});

test('DeepSeek routes keep the prefix cache intact and fold only near the window', async () => {
	const saved = { ...process.env };
	const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-cost-governor-'));
	delete process.env.PI_CONTEXT_BUDGET;
	process.env.PI_COST_BUDGET_USD = 'off';
	process.env.PI_CODING_AGENT_DIR = temp;
	try {
		const { default: register } = await import(extensionUrl);
		const { pi, hooks, entries } = fakePi();
		register(pi);
		const messages = largeConversation();
		assert.ok(estimateMessagesTokens(messages) > 100_000, 'the fixture is above the old flat budget');
		const deepseekCtx = fakeCtx();
		hooks.get('session_start').forEach((handler) => handler({ type: 'session_start' }, deepseekCtx));
		const untouched = hooks.get('context')[0]({ type: 'context', messages }, deepseekCtx);
		assert.equal(untouched, undefined, 'a DeepSeek request below 80% of its window is not rewritten');
		assert.equal(entries.some((entry) => entry.type === 'context-fold-v1'), false, 'no mid-session prefix rewrite is persisted');
		const otherCtx = fakeCtx({ model: { provider: 'anthropic', id: 'claude-sonnet-4-5', contextWindow: 200_000, maxTokens: 64_000, input: ['text'] } });
		const folded = hooks.get('context')[0]({ type: 'context', messages }, otherCtx);
		assert.ok(folded?.messages, 'a non-DeepSeek route keeps the existing budget');
		assert.equal(folded.messages[0].customType, 'context-fold');
		assert.ok(entries.some((entry) => entry.type === 'context-fold-v1'));
	} finally {
		for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
		Object.assign(process.env, saved);
		fs.rmSync(temp, { recursive: true, force: true });
	}
});

test('read_many batches independent files, caps one file and reports per-file failures', async () => {
	const saved = { ...process.env };
	const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-cost-governor-'));
	process.env.PI_COST_BUDGET_USD = 'off';
	process.env.PI_CODING_AGENT_DIR = temp;
	try {
		fs.writeFileSync(path.join(temp, 'alpha.txt'), 'alpha first\nalpha second\n');
		fs.writeFileSync(path.join(temp, 'beta.txt'), 'beta first\nbeta second\n');
		fs.writeFileSync(path.join(temp, 'large.txt'), `${'large line payload\n'.repeat(2200)}`);
		const { default: register } = await import(extensionUrl);
		const { pi, hooks, tools } = fakePi();
		register(pi);
		const ctx = fakeCtx({ cwd: temp });
		hooks.get('session_start').forEach((handler) => handler({ type: 'session_start' }, ctx));
		const tool = tools.get('read_many');
		assert.ok(tool, 'read_many is registered');
		const result = await tool.execute('read-many-1', { files: [{ path: 'alpha.txt' }, { path: 'beta.txt' }, { path: 'large.txt' }, { path: 'missing.txt' }] }, undefined, undefined, ctx);
		assert.match(result.content[0].text, /alpha first/);
		assert.match(result.content[0].text, /beta second/);
		assert.match(result.content[0].text, /read_many capped/);
		assert.match(result.content[0].text, /ERROR: .*missing\.txt|ERROR: ENOENT/);
		assert.equal(result.isError, undefined, 'one failed file does not fail the batch');
		assert.ok(result.details.files.some((file) => file.truncated === true));
		assert.ok(result.details.files.some((file) => file.error));
		assert.ok(fs.readdirSync(temp).length >= 3);
		const one = await tool.execute('read-many-2', { files: [{ path: 'alpha.txt' }] }, undefined, undefined, ctx);
		assert.equal(one.isError, true);
	} finally {
		for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
		Object.assign(process.env, saved);
		fs.rmSync(temp, { recursive: true, force: true });
	}
});

async function readManyFixture(t) {
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-read-many-'));
	const spill = path.join(cwd, 'spill');
	fs.mkdirSync(spill);
	const settings = { TMPDIR: spill, PI_CODING_AGENT_DIR: cwd, PI_CONTEXT_GOVERNOR: 'on' };
	const previous = Object.fromEntries(Object.keys(settings).map(key => [key, process.env[key]]));
	Object.assign(process.env, settings);
	t.after(() => {
		for (const [key, value] of Object.entries(previous)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		fs.rmSync(cwd, { recursive: true, force: true });
	});
	const { default: register } = await import(extensionUrl);
	const { pi, tools } = fakePi();
	register(pi);
	return { cwd, spill, tool: tools.get('read_many'), ctx: fakeCtx({ cwd }) };
}

function countReadManyFiles(t, cwd, afterRead) {
	const open = fsp.open;
	const opened = [];
	let bytes = 0;
	fsp.open = async (file, ...args) => {
		const handle = await open(file, ...args);
		if (typeof file === 'string' && path.dirname(file) === cwd) {
			const name = path.basename(file);
			opened.push(name);
			const readFile = handle.readFile.bind(handle);
			handle.readFile = async (...options) => {
				const result = await readFile(...options);
				bytes += result.length;
				afterRead?.(name);
				return result;
			};
		}
		return handle;
	};
	syncBuiltinESMExports();
	t.after(() => { fsp.open = open; syncBuiltinESMExports(); });
	return { opened, get bytes() { return bytes; } };
}

test('read_many skips exhausted slots before opening or spilling them and preserves ordered receipts', async t => {
	const { cwd, spill, tool, ctx } = await readManyFixture(t);
	const bytesPerFile = 1024 * 1024;
	const text = `${'x'.repeat(127)}\n`.repeat(bytesPerFile / 128);
	const files = Array.from({ length: 6 }, (_, index) => ({ path: `fixture-${index}.txt` }));
	for (const file of files) fs.writeFileSync(path.join(cwd, file.path), text);
	const io = countReadManyFiles(t, cwd);
	const result = await tool.execute('budget-exhausted', { files }, undefined, undefined, ctx);
	assert.equal(result.isError, undefined);
	assert.equal(result.details.totalChars, 64000);
	assert.deepEqual(result.details.files.map(item => item.path), files.map(item => item.path));
	assert.deepEqual(result.details.files.slice(3), files.slice(3).map(({ path }) => ({ path, chars: 0, skipped: true })));
	assert.deepEqual(io.opened, files.slice(0, 3).map(item => item.path));
	assert.equal(io.bytes, bytesPerFile * 3);
	const spills = fs.readdirSync(spill).filter(name => name.startsWith('pi-read-'));
	assert.equal(spills.reduce((sum, name) => sum + fs.statSync(path.join(spill, name)).size, 0), bytesPerFile * 3);
});

test('read_many propagates cancellation during its last file', async t => {
	const { cwd, tool, ctx } = await readManyFixture(t);
	const files = [{ path: 'first.txt' }, { path: 'last.txt' }];
	for (const file of files) fs.writeFileSync(path.join(cwd, file.path), 'fixture');
	const controller = new AbortController();
	const io = countReadManyFiles(t, cwd, name => {
		if (name === 'last.txt') controller.abort();
	});
	await assert.rejects(tool.execute('cancelled', { files }, controller.signal, undefined, ctx), /Operation aborted/);
	assert.deepEqual(io.opened, files.map(item => item.path));
});

test('economy mode lowers routine tool-continuation thinking, restores on errors and yields to a manual level', async () => {
	const saved = { ...process.env };
	const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-cost-governor-'));
	process.env.PI_COST_BUDGET_USD = '0.001';
	process.env.PI_CONTEXT_BUDGET = '8000';
	process.env.PI_CONTEXT_KEEP = '2000';
	process.env.PI_CODING_AGENT_DIR = temp;
	try {
		const { default: register } = await import(extensionUrl);
		const { pi, hooks, thinking } = fakePi();
		register(pi);
		// A route whose cache does not key on the thinking mode may step down; DeepSeek, Anthropic and Qwen templates may not.
		const ctx = fakeCtx({ model: { provider: 'openai', id: 'gpt-5', reasoning: true, thinkingLevelMap: { max: 'max' }, contextWindow: 400_000, maxTokens: 64_000, input: ['text'] } });
		hooks.get('session_start').forEach((handler) => handler({ type: 'session_start' }, ctx));
		assert.equal(thinking(), 'max');
		hooks.get('message_end')[0]({ message: { role: 'assistant', usage: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0, reasoning: 0, cost: { total: 0.002 } } } }, ctx);
		const turn = (tool, isError = false) => ({
			type: 'turn_end',
			message: { role: 'assistant', content: [{ type: 'toolCall', name: tool, arguments: { command: 'ls' } }] },
			toolResults: [{ isError }],
		});
		hooks.get('turn_end')[0](turn('bash'), ctx);
		assert.equal(thinking(), 'high', 'routine mechanical work steps down from max');
		hooks.get('turn_end')[0](turn('bash', true), ctx);
		assert.equal(thinking(), 'max', 'a failed tool keeps the configured ceiling');
		hooks.get('turn_end')[0](turn('write'), ctx);
		assert.equal(thinking(), 'max', 'judgment tools keep the configured ceiling');
		hooks.get('turn_end')[0](turn('bash'), ctx);
		assert.equal(thinking(), 'high', 'a later routine turn can step down again');
		// A shutdown must not persist an automatic level as the user's choice.
		hooks.get('session_shutdown')[0]({ type: 'session_shutdown' }, ctx);
		assert.equal(thinking(), 'max', 'shutdown restores the configured ceiling after an auto step-down');
		pi.setThinkingLevel('medium');
		hooks.get('turn_end')[0](turn('bash'), ctx);
		assert.equal(thinking(), 'medium', 'a manual selection disables automatic effort');
	} finally {
		for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
		Object.assign(process.env, saved);
		fs.rmSync(temp, { recursive: true, force: true });
	}
});

test('a model switch to a route lacking the configured level runs its clamp without re-applying the level every turn, and keeps the ceiling', async () => {
	const saved = { ...process.env };
	const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-cost-governor-'));
	process.env.PI_COST_BUDGET_USD = '0.001';
	process.env.PI_CODING_AGENT_DIR = temp;
	try {
		const { default: register } = await import(extensionUrl);
		const withMax = { provider: 'openai', id: 'gpt-5', reasoning: true, thinkingLevelMap: { max: 'max' }, contextWindow: 400_000, maxTokens: 64_000, input: ['text'] };
		const upToHigh = { provider: 'openai', id: 'gpt-mini', reasoning: true, contextWindow: 400_000, maxTokens: 64_000, input: ['text'] };
		const route = { model: withMax };
		const { pi, hooks, entries, sets, setOptions, thinking } = fakePi(route);
		register(pi);
		const ctx = fakeCtx({ model: withMax });
		hooks.get('session_start').forEach((handler) => handler({ type: 'session_start' }, ctx));
		hooks.get('message_end')[0]({ message: { role: 'assistant', usage: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0, reasoning: 0, cost: { total: 0.002 } } } }, ctx);
		const routine = { type: 'turn_end', message: { role: 'assistant', content: [{ type: 'toolCall', name: 'bash', arguments: { command: 'ls' } }] }, toolResults: [{ isError: false }] };
		hooks.get('turn_end')[0](routine, ctx);
		assert.equal(thinking(), 'high', 'economy stepped the level down from max');
		assert.deepEqual(setOptions, [{ automatic: true }], 'the step-down is announced as the harness\'s own, not the user\'s choice');
		route.model = upToHigh;
		const next = fakeCtx({ model: upToHigh });
		for (const handler of hooks.get('model_select')) handler({ type: 'model_select', model: upToHigh, previousModel: withMax, source: 'set' }, next);
		const saves = () => entries.filter((entry) => entry.type === 'jev-effort-v1');
		assert.ok(saves().every((entry) => entry.data.ceiling === 'max'), 'the configured ceiling is kept for a later switch back');
		const settled = { saves: saves().length, sets: sets.length };
		for (let i = 0; i < 3; i++) hooks.get('turn_end')[0]({ ...routine, message: { ...routine.message, content: [{ type: 'toolCall', name: 'write', arguments: {} }] } }, next);
		assert.deepEqual({ saves: saves().length, sets: sets.length }, settled, 'later turns neither set the level again nor persist it');
		assert.equal(thinking(), 'high');
	} finally {
		for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
		Object.assign(process.env, saved);
		fs.rmSync(temp, { recursive: true, force: true });
	}
});

test('economy mode never flips thinking on a route where the change re-bills the cached prefix', async () => {
	const saved = { ...process.env };
	const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-cost-governor-'));
	process.env.PI_COST_BUDGET_USD = '0.001';
	process.env.PI_CODING_AGENT_DIR = temp;
	try {
		const { default: register } = await import(extensionUrl);
		const { pi, hooks, thinking } = fakePi();
		register(pi);
		const ctx = fakeCtx();
		hooks.get('session_start').forEach((handler) => handler({ type: 'session_start' }, ctx));
		hooks.get('message_end')[0]({ message: { role: 'assistant', usage: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0, reasoning: 0, cost: { total: 0.002 } } } }, ctx);
		for (let i = 0; i < 3; i++) hooks.get('turn_end')[0]({ type: 'turn_end', message: { role: 'assistant', content: [{ type: 'toolCall', name: 'bash', arguments: { command: 'ls' } }] }, toolResults: [{ isError: false }] }, ctx);
		assert.equal(thinking(), 'max', 'DeepSeek measured: a thinking change misses the cache on most requests, so the configured level stays');
	} finally {
		for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
		Object.assign(process.env, saved);
		fs.rmSync(temp, { recursive: true, force: true });
	}
});

test('a file read_many delivered whole counts as read for the edit guard; a capped, skipped or failed one does not', async t => {
	const bundle = fs.readFileSync(new URL('../agent/extensions/pi-lens/dist/index.js', import.meta.url), 'utf8');
	const source = /var READ_TOOL_MAX_LINES = 2000;\nfunction recordReadManyCoverage\(event, ctx, runtime2\) \{[\s\S]*?\n\}\n(?=function getEffectiveReadLimit)/.exec(bundle)?.[0];
	assert.ok(source, 'the lens carries the read_many coverage owner');
	assert.match(bundle, /if \(rtToolName === "read_many"\) \{\s*try \{ recordReadManyCoverage\(event, ctx, runtime\); \}/, 'and its tool_result handler calls it');
	const lines = { '/p/whole.js': 40, '/p/ranged.js': 900, '/p/huge.csv': 5000, '/p/capped.js': 800, '/p/vendor/x.js': 10 };
	const recorded = [];
	const record = new Function('resolveToolCallFilePath', 'nodeFs12', 'isExternalOrVendorFile', 'getEffectiveReadLimit', `${source}; return recordReadManyCoverage;`)(
		(raw, cwd) => ({ path: raw.startsWith('/') ? raw : `${cwd}/${raw}` }),
		{ existsSync: file => file in lines },
		file => file.includes('/vendor/'),
		(file, input) => input.limit ?? Math.max(1, lines[file] - (input.offset ?? 1) + 1),
	);
	const files = [
		{ path: 'whole.js' }, { path: 'ranged.js', offset: 101, limit: 50 }, { path: 'huge.csv' }, { path: 'capped.js' },
		{ path: 'vendor/x.js' }, { path: 'missing.js' }, { path: 'failed.js' }, { path: 'late.js' },
	];
	const details = { files: [
		{ path: 'whole.js', chars: 900, truncated: false }, { path: 'ranged.js', chars: 2000, truncated: false }, { path: 'huge.csv', chars: 20000, truncated: false },
		{ path: 'capped.js', chars: 24000, truncated: true }, { path: 'vendor/x.js', chars: 100, truncated: false }, { path: 'missing.js', chars: 10, truncated: false },
		{ path: 'failed.js', error: 'ENOENT' }, { path: 'late.js', chars: 0, skipped: true },
	] };
	const runtime = { projectRoot: '/p', turnIndex: 3, peekWriteIndex: () => 7, readGuard: { recordRead: entry => recorded.push(entry) } };
	assert.equal(record({ toolName: 'read_many', input: { files }, details }, { cwd: '/p' }, runtime), 3);
	assert.deepEqual(recorded.map(({ timestamp, ...entry }) => entry), [
		{ filePath: '/p/whole.js', requestedOffset: 1, requestedLimit: 40, effectiveOffset: 1, effectiveLimit: 40, expandedByLsp: false, turnIndex: 3, writeIndex: 7 },
		{ filePath: '/p/ranged.js', requestedOffset: 101, requestedLimit: 50, effectiveOffset: 101, effectiveLimit: 50, expandedByLsp: false, turnIndex: 3, writeIndex: 7 },
		// The read tool shows at most 2000 lines of a longer file, so no more than that is claimed.
		{ filePath: '/p/huge.csv', requestedOffset: 1, requestedLimit: 2000, effectiveOffset: 1, effectiveLimit: 2000, expandedByLsp: false, turnIndex: 3, writeIndex: 7 },
	]);
	// A result whose details do not line up with the request records nothing.
	recorded.length = 0;
	assert.equal(record({ toolName: 'read_many', input: { files: [{ path: 'whole.js' }, { path: 'ranged.js' }] }, details: { files: [{ path: 'ranged.js', chars: 5 }] } }, { cwd: '/p' }, runtime), 0);
	assert.equal(record({ toolName: 'read_many', input: {}, details: undefined }, { cwd: '/p' }, runtime), 0);

	const { cwd, tool, ctx } = await readManyFixture(t);
	process.env.TMPDIR = path.join(cwd, 'unavailable');
	const actualFiles = [{ path: 'oversize.txt' }, { path: 'lossy.txt' }, { path: 'whole.txt' }];
	const contents = ['x'.repeat(60 * 1024), 'x\n'.repeat(2200), 'everything\n'];
	for (const [i, item] of actualFiles.entries()) {
		const absolute = path.join(cwd, item.path);
		fs.writeFileSync(absolute, contents[i]);
		lines[absolute] = contents[i].split('\n').length;
	}
	const actual = await tool.execute('native-truncation', { files: actualFiles }, undefined, undefined, ctx);
	assert.deepEqual(actual.details.files.map(item => item.truncated), [true, true, false]);
	assert.ok(actual.details.files.every(item => item.fullOutputPath === undefined));
	assert.match(actual.content[0].text, /Line 1 is .*exceeds/);
	assert.match(actual.content[0].text, /Could not save full read output/);
	assert.equal(record({ toolName: 'read_many', input: { files: actualFiles }, details: actual.details }, ctx, { ...runtime, projectRoot: cwd }), 1);
	assert.deepEqual(recorded.map(item => item.filePath), [path.join(cwd, 'whole.txt')]);
});

test('a shell read counts for the edit guard when it names files by a glob or after a cd', () => {
	const bundle = fs.readFileSync(new URL('../agent/extensions/pi-lens/dist/index.js', import.meta.url), 'utf8');
	const slice = (from, to) => { const start = bundle.indexOf(from), end = bundle.indexOf(to, start); assert.ok(start > 0 && end > start, from); return bundle.slice(start, end); };
	const source = slice('function stripQuotes(token) {', 'function commandSegments(command) {') + slice('function extractReadPathsFromCommand(command, cwd) {', 'function grepHasLineNumbers(args) {');
	const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'yp-shell-read-'));
	try {
		fs.mkdirSync(path.join(temp, 'src')); fs.mkdirSync(path.join(temp, 'app/lib'), { recursive: true }); fs.mkdirSync(path.join(temp, 'many'));
		for (const [file, lines] of [['src/cart.js', 12], ['src/price.js', 4], ['src/notes.bin', 3], ['app/lib/a.js', 30], ['top.js', 5]]) fs.writeFileSync(path.join(temp, file), 'x\n'.repeat(lines - 1) + 'x');
		for (let i = 0; i < 20; i++) fs.writeFileSync(path.join(temp, 'many', `f${i}.js`), 'x');
		const extract = new Function('nodeFs2', 'path72', 'isReadableSourceFile', 'countFileLines', `${source}; return extractReadPathsFromCommand;`)(
			fs, path, file => /\.js$/.test(file), file => fs.readFileSync(file, 'utf8').split('\n').length);
		const spans = command => extract(command, temp).map(span => `${path.relative(temp, span.filePath)}:${span.offset}+${span.limit}`);
		assert.deepEqual(spans('cat src/cart.js'), ['src/cart.js:1+12']);
		// The trial that showed the gap: every file the glob printed was read.
		assert.deepEqual(spans('find src -type f | head -50 && echo "---" && cat src/*.js'), ['src/cart.js:1+12', 'src/price.js:1+4']);
		assert.deepEqual(spans('cd app && cat lib/a.js'), ['app/lib/a.js:1+30']);
		assert.deepEqual(spans('cd app/lib && head -n 10 *.js'), ['app/lib/a.js:1+10']);
		assert.deepEqual(spans(`cd ${temp}/app && sed -n '5,9p' lib/a.js && cd .. && cat top.js`), ['app/lib/a.js:5+5', 'top.js:1+5']);
		// Nothing is claimed for a pattern that matched more than a reply shows whole, one that descends, or one that matched nothing.
		assert.deepEqual(spans('cat many/*.js'), []);
		assert.deepEqual(spans('cat **/*.js'), []);
		assert.deepEqual(spans('cat src/*.ts'), []);
		assert.deepEqual(spans('cd nowhere && cat top.js'), []);
	} finally { fs.rmSync(temp, { recursive: true, force: true }); }
});


test('recent same-model DeepSeek resume preserves the prefix; cold, route switch and tree resumes compact', async () => {
	const old = process.env.PI_CONTEXT_BUDGET;
	process.env.PI_CONTEXT_BUDGET = '100000';
	try {
		const { default: register } = await import(extensionUrl);
		const messages = syntheticConversation(220);
		const model = { provider: 'deepseek', id: 'deepseek-flash', contextWindow: 384000, cost: { input: 1 } };
		assert.ok(estimateMessagesTokens(messages) > 60000 && estimateMessagesTokens(messages) < 100000);
		const evaluate = (age, id, event = 'session_start', hit = 70000) => {
			const { pi, hooks } = fakePi();
			register(pi);
			const branch = [{ type: 'message', message: { role: 'assistant', provider: 'deepseek', model: id, timestamp: Date.now() - age, stopReason: 'stop',
				usage: { input: 75000 - hit, output: 10, cacheRead: hit, cacheWrite: 0, cacheReadReported: true, cost: { total: 0.0001 } } } }];
			const ctx = fakeCtx({ model, sessionManager: { getSessionId: () => 'deepseek-hot-resume', getBranch: () => branch } });
			hooks.get(event).forEach(handler => handler({ type: event }, ctx));
			return hooks.get('context')[0]({ type: 'context', messages }, ctx);
		};
		assert.equal(evaluate(5000, model.id), undefined, 'hot resume keeps append-only request history');
		assert.ok(evaluate(12 * 60000, model.id)?.messages, 'old cached response does not imply a warm resume');
		assert.ok(evaluate(5000, 'deepseek-v4-pro')?.messages, 'model switch does not transfer cache');
		assert.ok(evaluate(5000, model.id, 'session_tree')?.messages, 'tree navigation keeps cold protections');
		assert.ok(evaluate(5000, model.id, 'session_start', 10000)?.messages, 'only an observed high hit ratio qualifies');
	} finally {
		if (old === undefined) delete process.env.PI_CONTEXT_BUDGET; else process.env.PI_CONTEXT_BUDGET = old;
	}
});

test('fold replay preserves its pruned prefix when reminders are appended', () => {
 const messages = [user('task'), assistant('old '.repeat(4000)), assistant('recent '.repeat(100)),
  {role:'custom',customType:'reminders',content:'old'}, assistant('between'),
  {role:'custom',customType:'reminders',content:'latest'}, assistant('tail')];
 const result = createFold(messages, {budgetTokens:1000, keepRecentTokens:2000});
 assert.ok(result);
 assert.deepEqual(applyFold(messages, result.fold), result.messages);
 assert.equal(result.messages.some(m => m.content === 'old'), false);
 assert.equal(result.messages.some(m => m.content === 'latest'), true);
 const later = [{role:'custom',customType:'reminders',content:'new'}, assistant('next'), {role:'custom',customType:'reminders',content:'newer'}];
 assert.deepEqual(applyFold([...messages,...later], result.fold), [...result.messages,...later]);
});

test('text-heavy tools cap text while preserving images', async () => {
 const saved = process.env.PI_COST_BUDGET_USD; process.env.PI_COST_BUDGET_USD = 'off';
 try {
  const {default: register} = await import(extensionUrl); const {pi,hooks} = fakePi(); register(pi);
  const ctx = fakeCtx(); hooks.get('session_start')[0]({},ctx);
  const image = {type:'image',data:'example',mimeType:'image/png'};
  for (const toolName of ['git_info','fetch_content','ui_explore','browser_session']) {
   const result = await hooks.get('tool_result')[0]({toolName,content:[{type:'text',text:'a'.repeat(30000)},image]},ctx);
   assert.ok(result.content.find(b => b.type === 'text').text.length <= 16000);
   assert.ok(result.content.includes(image));
  }
 } finally { if(saved === undefined) delete process.env.PI_COST_BUDGET_USD; else process.env.PI_COST_BUDGET_USD = saved; }
});

test('normal routine reads step down once and restore on edits or one error, except on cache-breaking routes', async () => {
 const saved = process.env.PI_COST_BUDGET_USD; process.env.PI_COST_BUDGET_USD = 'off';
 try {
  const {default: register} = await import(extensionUrl);
  for (const provider of ['openai','deepseek']) {
   const {pi,hooks,thinking} = fakePi(); register(pi);
   const ctx = fakeCtx({model:{provider,id: provider === 'openai' ? 'gpt-5' : 'deepseek-flash',reasoning:true,thinkingLevelMap:{max:'max',xhigh:'xhigh',high:'high',medium:'medium',low:'low'},contextWindow:400000}});
   hooks.get('session_start')[0]({},ctx);
   const turn = (name, args={}) => hooks.get('turn_end')[0]({message:{role:'assistant',content:[{type:'toolCall',name,arguments:args}]},toolResults:[{isError:false}]},ctx);
   turn('read'); assert.equal(thinking(),'max'); turn('read');
   if (provider === 'deepseek') { assert.equal(thinking(),'max'); continue; }
   assert.equal(thinking(),'xhigh'); turn('edit',{path:'a'}); assert.equal(thinking(),'max');
   turn('read'); turn('read'); assert.equal(thinking(),'xhigh');
   await hooks.get('tool_result')[0]({toolName:'read',isError:true,content:[]},ctx); assert.equal(thinking(),'max');
  }
 } finally { if(saved === undefined) delete process.env.PI_COST_BUDGET_USD; else process.env.PI_COST_BUDGET_USD = saved; }
});

test('provider policy refusal notifies once per run, independent of adaptive effort', async () => {
 const saved = process.env.PI_ADAPTIVE_EFFORT; process.env.PI_ADAPTIVE_EFFORT = 'off';
 try {
  const {default: register} = await import(extensionUrl); const {pi,hooks} = fakePi(); register(pi);
  const ctx = fakeCtx(); hooks.get('session_start')[0]({},ctx);
  const end = message => hooks.get('turn_end')[0]({message},ctx);
  end({role:'assistant',stopReason:'error',errorMessage:'rate limit 429'});
  assert.equal(ctx.notifications.length,0);
  const refusal = {role:'assistant',stopReason:'content_filter'};
  end(refusal); end(refusal); assert.equal(ctx.notifications.length,1);
  assert.match(ctx.notifications[0].text,/provider policy/i);
  await hooks.get('before_agent_start')[0]({prompt:'Continue'},ctx);
  end(refusal); assert.equal(ctx.notifications.length,2);
 } finally { if(saved === undefined) delete process.env.PI_ADAPTIVE_EFFORT; else process.env.PI_ADAPTIVE_EFFORT=saved; }
});

test('fold excludes hidden history and only reports completed work from matching receipts', () => {
 const calls = [{role:'assistant', content:[
  {type:'toolCall',id:'fail',name:'write',arguments:{path:'failed.txt'}},
  {type:'toolCall',id:'pending',name:'edit',arguments:{path:'pending.txt'}},
  {type:'toolCall',id:'test',name:'bash',arguments:{command:'npm test'}},
  {type:'toolCall',id:'read',name:'read',arguments:{path:'sample.js'}},
 ]}];
 const digest = buildDigest([user('HIDDEN', {excludeFromContext:true}), ...calls,
  toolResult('fail','permission denied',{isError:true}), toolResult('read','ok\nthrow new Error: demo'),
  toolResult('test','12 passed, 0 failed')]);
 assert.doesNotMatch(digest,/HIDDEN|failed.txt|pending.txt|Verification seen: ok|throw new Error/);
 assert.match(digest,/Verification seen: 12 passed, 0 failed/);
 assert.match(digest,/permission denied/);
});

test('rewritten history invalidates summaries even when cutoff and long message prefixes match', () => {
 const messages = syntheticConversation();
 messages[0] = user('a'.repeat(3000)+'old');
 const {fold} = createFold(messages,{budgetTokens:3000,keepRecentTokens:800});
 assert.ok(applyFold(structuredClone(messages),fold));
 const other = structuredClone(messages);
 other[0].content[0].text = 'a'.repeat(3000)+'new';
 assert.equal(applyFold(other,fold),undefined);
 assert.ok(applyFold([...messages,user('next')],fold));
 assert.equal(createFold(messages,{budgetTokens:1,keepRecentTokens:1e9}),undefined);
 assert.equal(createFold(messages,{budgetTokens:1,keepRecentTokens:200,minFoldTokens:1e9}),undefined);
});

test('a later passing line cannot erase a failed test from a folded receipt', () => {
 for(const output of ['2 failed\n3 passed','7 passed, 1 error','not ok 1 case\nok 2 case']) {
  const call=assistant('',[{name:'bash',arguments:{command:'pytest | tee log'}}]);
  const digest=buildDigest([call,toolResult(call.content[0].id,output)]);
  assert.match(digest,/Errors seen/);
  assert.doesNotMatch(digest,/Verification seen/);
 }
});

test('warm history follows measured reuse and pricing, capped by route, window and user budget', async t => {
	const old = process.env.PI_CONTEXT_BUDGET;
	delete process.env.PI_CONTEXT_BUDGET;
	t.after(() => { if (old !== undefined) process.env.PI_CONTEXT_BUDGET = old; else delete process.env.PI_CONTEXT_BUDGET; });
	const { default: register } = await import(extensionUrl);
	const messages = largeConversation(112);
	const size = estimateMessagesTokens(messages);
	assert.ok(size > 100000 && size < 145000);
	const gpt = { provider: 'openai-codex', id: 'gpt-fixture', contextWindow: 272000 };
	const cheap = { provider: 'gateway', id: 'fast', contextWindow: 256000, cost: { input: 1, cacheRead: 0.02 } };
	const run = (model, override = {}, event, resume = false, history = messages) => {
		const { pi, hooks } = fakePi();
		register(pi);
		const message = { role: 'assistant', provider: model.provider, model: model.id, timestamp: Date.now(), stopReason: 'toolUse',
			usage: { input: 2000, cacheRead: size - 3000, cacheReadReported: true, ...override } };
		const ctx = fakeCtx({ model, sessionManager: { getBranch: () => resume ? [{ type: 'message', message }] : [] } });
		hooks.get('session_start')[0]({}, ctx);
		if (!resume) hooks.get('message_end')[0]({ message }, ctx);
		if (event) hooks.get(event)[0]({}, ctx);
		return hooks.get('context')[0]({ messages: history }, ctx)?.messages?.[0]?.customType;
	};
	for (const model of [gpt, cheap]) {
		assert.equal(run(model), undefined, model.provider);
		assert.equal(run(model, {}, undefined, true), undefined, 'quick reopen');
		assert.equal(run(model, { cacheReadReported: false }), 'context-fold');
		assert.equal(run(model, { cacheRead: 0 }), 'context-fold');
		assert.equal(run(model, { cacheRead: 10000 }), 'context-fold', 'small hit cannot justify a giant new prompt');
		assert.equal(run(model, {}, 'session_compact'), 'context-fold');
		assert.equal(run(model, {}, 'model_select'), 'context-fold');
		assert.equal(run({ ...model, contextWindow: 128000 }), 'context-fold');
	}
	const expanded = syntheticConversation(230);
	assert.ok(estimateMessagesTokens(expanded) > 66000 && estimateMessagesTokens(expanded) < 100000);
	for (const route of [cheap, { ...cheap, provider: 'deepseek' }, { ...gpt, cost: { input: 1 } }]) {
		assert.equal(run(route, { cacheRead: 48000 }, undefined, true, expanded), 'context-fold', 'resume evidence covers only 50k plus growth');
	}
	assert.equal(run(cheap, { cost: { rates: { input: 1, cacheRead: 0.95 } } }), "context-fold", "actual rates beat catalog");
	assert.equal(run({ ...cheap, cost: { input: 1, cacheRead: 0.9 } }), 'context-fold');
	process.env.PI_CONTEXT_BUDGET = '90000';
	assert.equal(run(gpt), 'context-fold');
});


test('repeated shell output keeps changed evidence and spills its full current result', async () => {
 const oldEnv = process.env.PI_CODING_AGENT_DIR;
 const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-output-delta-'));
 process.env.PI_CODING_AGENT_DIR = temp;
 try {
  const { default: register } = await import(extensionUrl);
  const { pi, hooks } = fakePi(); register(pi);
  const ctx = fakeCtx(); hooks.get('session_start')[0]({}, ctx);
  const lines = Array.from({length: 200}, (_, i) => `line ${i}: ${'x'.repeat(30)}`);
  const run = async text => hooks.get('tool_result')[0]({toolName:'bash', input:{command:'some-status'}, content:[{type:'text',text}], isError:false, details:{}},ctx);
  assert.equal(await run(lines.join('\n')), undefined);
  lines[100] = 'line 100: changed evidence';
  const changed = await run(lines.join('\n'));
  assert.match(changed.content[0].text, /changed evidence/);
  const file = changed.content[0].text.match(/Full output: ([^\]]+)/)[1];
  assert.equal(fs.readFileSync(file,'utf8'), lines.join('\n'));
  assert.ok(changed.content[0].text.length < lines.join('\n').length);
  hooks.get('session_compact')[0]();
  assert.equal(await run(lines.join('\n')), undefined);
 } finally { if (oldEnv === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = oldEnv; fs.rmSync(temp,{recursive:true,force:true}); }
});
