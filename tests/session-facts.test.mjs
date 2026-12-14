import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { SessionManager, sessionEntryToContextMessages } from '../core/coding-agent/dist/core/session-manager.js';

// No test here may reach the decision model over the network.
process.env.PI_JEV = 'off';

const root = path.resolve(import.meta.dirname, '..');
const extensionUrl = pathToFileURL(path.join(root, 'agent/extensions/session-facts.ts')).href;
const { default: registerSessionFacts, hurryRequested, sessionFactsText, HURRY_NOTE } = await import(extensionUrl);

/** An assistant message entry with usage, as the session file stores it. */
const assistantEntry = ({ input = 4000, output = 200, cacheRead = 96000, total = 0.012 } = {}) => ({
	type: 'message',
	message: {
		role: 'assistant', provider: 'fixture', model: 'fixture-model', timestamp: Date.now(),
		usage: { input, output, cacheRead, cacheWrite: 0, ...(total === null ? {} : { cost: { input: total / 2, output: total / 2, cacheRead: 0, cacheWrite: 0, total } }) },
	},
});

/** The event shapes the core emits, plus the session state each handler reads. */
function fixture(t, { settings: given, entries = [], judge } = {}) {
	// A decision model that answers with the given scores; without one the run has no decision model at all.
	const settings = judge ? { ...given, team: { ...given?.team, decision: 'openrouter/deepseek/deepseek-v4-flash' } } : given;
	const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-session-facts-'));
	const saved = { ...process.env };
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-session-facts-cwd-'));
	process.env.PI_CODING_AGENT_DIR = temp;
	if (judge) process.env.PI_JEV = 'on';
	if (settings) fs.writeFileSync(path.join(temp, 'settings.json'), JSON.stringify(settings));
	t.after(() => {
		for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
		Object.assign(process.env, saved);
		fs.rmSync(temp, { recursive: true, force: true });
		fs.rmSync(cwd, { recursive: true, force: true });
	});
	const hooks = new Map();
	const notifications = [];
	const sent = [];
	const manager = SessionManager.inMemory(cwd);
	const branch = () => manager.getBranch();
	const fixtureModel = { provider: 'fixture', id: 'fixture-model', contextWindow: 128000, maxTokens: 1000 };
	const decisionModel = { provider: 'openrouter', id: 'deepseek/deepseek-v4-flash', api: 'openai-completions', maxTokens: 1200 };
	const judged = [];
	const ctx = {
		cwd,
		model: fixtureModel,
		...(judge ? { modelRegistry: {
			getAvailable: () => [decisionModel],
			completeSimple: async (_model, request) => {
				judged.push(JSON.parse(request.messages[0].content[0].text));
				const scores = typeof judge === 'function' ? judge() : judge;
				return { stopReason: 'stop', content: [{ type: 'text', text: JSON.stringify(scores) }], usage: { input: 10, output: 5, cost: { total: 0, complete: true } } };
			},
		} } : {}),
		getContextUsage: () => ({ tokens: 41000, contextWindow: 128000 }),
		hasUI: true,
		ui: { notify: (text, kind) => notifications.push({ text, kind }) },
		sessionManager: {
			getSessionId: () => 'session-facts-fixture',
			getEntries: () => (entries.length ? entries : branch()),
			getBranch: () => (entries.length ? entries : branch()),
		},
	};
	const pi = {
		on(name, handler) {
			const list = hooks.get(name) ?? [];
			list.push(handler);
			hooks.set(name, list);
		},
		registerTool() {},
		appendEntry() {},
		sendMessage(message, options) { sent.push({ message, options }); },
		getThinkingLevel: () => 'off',
		setThinkingLevel() {},
	};
	const emit = async (name, event = {}, context = ctx) => {
		const responses = [];
		for (const handler of hooks.get(name) ?? []) {
			const response = await handler(event, context);
			if (response !== undefined) responses.push(response);
		}
		return responses;
	};
	/** A human message: the input event, then the run's first request. */
	const humanMessage = async (text) => {
		await emit('input', { type: 'input', text, source: 'interactive' });
		return emit('before_agent_start', { type: 'before_agent_start', prompt: text, systemPrompt: 'BASE' });
	};
	const store = (message) => manager.appendCustomMessageEntry(message.customType, message.content, message.display, message.details);
	const stored = () => manager.getEntries().filter((entry) => entry.type === 'custom_message');
	/**
	 * One tool result of the run. Returns the steer it caused, or
	 * undefined. The note is a message of its own, queued behind the tool
	 * results in hand and shown; the tool result itself is never changed.
	 */
	const toolResult = async (id, { toolName = 'bash', isError = false, input = {} } = {}) => {
		const before = sent.length;
		const responses = await emit('tool_result', { type: 'tool_result', toolName, toolCallId: id, input, content: [{ type: 'text', text: 'ok' }], isError, details: {} });
		assert.equal(responses.length, 0, 'the tool result is left as the tool returned it');
		assert.ok(sent.length - before <= 1, 'at most one note per tool result');
		if (sent.length === before) return undefined;
		const { message, options } = sent.at(-1);
		assert.deepEqual({ customType: message.customType, display: message.display, options }, { customType: 'course-check', display: true, options: { deliverAs: 'steer' } });
		return message.content;
	};
	return { pi, hooks, emit, ctx, humanMessage, store, stored, manager, notifications, entries, toolResult, sent, judged };
}

const NOW_SHAPE = /^Now: [A-Z][a-z]{2} \d{1,2} [A-Z][a-z]{2} \d{4}, \d{2}:\d{2} \([A-Za-z/_+0-9]+\)\./;

test('one stored model-only facts message per human message, byte-stable on later requests', async (t) => {
	const f = fixture(t, { entries: [assistantEntry()] });
	registerSessionFacts(f.pi);
	const [first] = await f.humanMessage('Add a retry to the uploader.');
	assert.ok(first?.message, 'the first human message carries a facts message');
	assert.equal(first.message.customType, 'session-facts');
	assert.equal(first.message.display, false, 'the message is model-only');
	assert.match(first.message.content, NOW_SHAPE);
	assert.match(first.message.content, /Session: \$0\.012, context 41k of 128k tokens, cache hits 96%\./);
	assert.doesNotMatch(first.message.content, /Last run/, 'the first message has no finished run to report');
	f.store(first.message);

	// Later turns of the same run add nothing: the line is stored, not
	// regenerated, so the prompt prefix keeps its bytes.
	await f.emit('turn_end', { type: 'turn_end', message: { role: 'assistant' }, toolResults: [] });
	assert.equal((await f.emit('before_agent_start', { type: 'before_agent_start', prompt: 'x' })).length, 0);

	const [second] = await f.humanMessage('Also update the README.');
	f.store(second.message);
	assert.equal(f.stored().length, 2, 'exactly one stored message per human message');
	const replayed = f.stored().map((entry) => sessionEntryToContextMessages(entry)[0].content);
	assert.equal(replayed[0], first.message.content, 'the stored message replays byte-identically on the next request');
	assert.equal(replayed[1], second.message.content);
	assert.match(replayed[1], /Last run: \d+ min\.$/m, 'a run that cost nothing reports its minutes only');
});

test('run budgets read the accounting projection once per revision and omit an incomplete starting balance', async t => {
	const f = fixture(t, { entries: [assistantEntry({ total: 10 })] });
	let revision = 1, reads = 0, incomplete = false;
	let accounting = [assistantEntry({ total: 0.02 })];
	Object.assign(f.ctx.sessionManager, {
		getAccountingEntries: () => { reads++; return accounting; },
		getAccountingEntriesRevision: () => revision,
		isAccountingIncomplete: () => incomplete,
	});
	registerSessionFacts(f.pi);
	const [start] = await f.humanMessage('Check the invoice.');
	assert.match(start.message.content, /Session: \$0\.02/);
	for (let i = 0; i < 20; i++) await f.emit('turn_end');
	assert.equal(reads, 1, 'unchanged billing is not rescanned on repeated budget reads');
	accounting = [assistantEntry({ total: 0.12 })];
	revision++;
	await f.emit('turn_end');
	assert.equal(reads, 2);
	incomplete = true;
	revision++;
	const [damaged] = await f.humanMessage('Continue.');
	assert.doesNotMatch(damaged.message.content, /\$/);
	incomplete = false;
	revision++;
	await f.emit('turn_end');
	const [recovered] = await f.humanMessage('Check again.');
	assert.match(recovered.message.content, /Session: \$0\.12/);
	assert.match(recovered.message.content, /Last run: \d+ min\./, 'a lost starting balance cannot measure run cost');
});

test('unknown figures are left out: no price, no cache data, no context usage', async (t) => {
	const unpriced = fixture(t, { entries: [assistantEntry({ total: null })] });
	registerSessionFacts(unpriced.pi);
	const [message] = await unpriced.humanMessage('Check the build.');
	assert.match(message.message.content, NOW_SHAPE);
	assert.doesNotMatch(message.message.content, /\$/, 'no price is known for the model');
	assert.match(message.message.content, /cache hits 96%/, 'cache data is still measured without pricing');
	assert.doesNotMatch(message.message.content, /Last run/);

	const bare = fixture(t, {});
	bare.ctx.getContextUsage = () => undefined;
	bare.ctx.model = { provider: 'fixture', id: 'fixture-model' };
	registerSessionFacts(bare.pi);
	const [plain] = await bare.humanMessage('Say hello.');
	assert.doesNotMatch(plain.message.content, /Session:|Last run|Guides that match/, 'nothing is invented when no figure is known');
	assert.match(plain.message.content, /\nWhere: .+ is a plain folder with no repository\.\nMachine: [^\n]+\.$/, 'the first facts line also describes the machine, once');

	const unpricedRun = fixture(t, { entries: [assistantEntry({ total: null })] });
	registerSessionFacts(unpricedRun.pi);
	const [firstTurn] = await unpricedRun.humanMessage('First.');
	unpricedRun.store(firstTurn.message);
	const [secondTurn] = await unpricedRun.humanMessage('Second.');
	assert.match(secondTurn.message.content, /Last run: \d+ min\./);
	assert.doesNotMatch(secondTurn.message.content, /\$/, 'an unpriced run reports its minutes only');
});

test('the line goes with a human message that starts a run, never with one the harness sent', async (t) => {
	const f = fixture(t, { entries: [assistantEntry()] });
	registerSessionFacts(f.pi);
	const harnessMessage = async () => {
		await f.emit('input', { type: 'input', text: 'Continue the goal.', source: 'extension' });
		return f.emit('before_agent_start', { type: 'before_agent_start', prompt: 'Continue the goal.', systemPrompt: 'BASE' });
	};
	assert.equal((await f.humanMessage('Start.')).length, 1);

	// A steering message joins the running agent: the core emits its input
	// event, but no new before_agent_start. Its line must not wait for the
	// next message the harness sends.
	await f.emit('input', { type: 'input', text: 'Also keep the old name.', source: 'interactive', streamingBehavior: 'steer' });
	await f.emit('agent_end', { type: 'agent_end', messages: [] });
	assert.equal((await harnessMessage()).length, 0, 'a steered run leaves no line behind');

	// A human message refused before its run started leaves none either.
	await f.emit('input', { type: 'input', text: 'Refused before the first request.', source: 'interactive' });
	assert.equal((await harnessMessage()).length, 0, 'a message that never ran leaves no line behind');

	assert.equal((await f.humanMessage('Next.')).length, 1, 'the next human message has its line');
});

test('the first run of a session is measured from zero, and small amounts stay readable', async (t) => {
	const f = fixture(t, { settings: { run: { softMinutes: 0, softUsd: 0.0015 } } });
	registerSessionFacts(f.pi);
	const [first] = await f.humanMessage('Count the lines.');
	assert.doesNotMatch(first.message.content, /\$/, 'nothing is spent yet, so no amount is shown');

	// The first priced request arrives after the run began: the run has a cost
	// from then on, so its budget can be passed and the next line can report it.
	f.entries.push(assistantEntry({ total: 0.002 }));
	assert.equal(await f.toolResult('c1'), undefined, 'without a decision model nothing goes to the model');
	assert.match(f.notifications.at(-1).text, /^Checkpoint at \$0\.0020 \/ \d+ min: on track \(no decision model is available\)\.$/);
	const [second] = await f.humanMessage('Thanks.');
	assert.match(second.message.content, /Session: \$0\.002, .*Last run: \d+ min, \$0\.002\./);

	const { sessionFactsText } = await import(extensionUrl);
	const line = (input) => sessionFactsText({ now: new Date(0), zone: 'UTC', ...input }).split('\n')[0];
	assert.doesNotMatch(line({ usd: 0.0000006 }), /\$|Session/, 'an amount that rounds to nothing is left out');
	assert.match(line({ usd: 0.00038781 }), /Session: \$0\.0004\./);
	assert.match(line({ usd: 1.239 }), /Session: \$1\.24\./);
});

test('unreadable team settings give the run the default budget', async (t) => {
	const f = fixture(t, { settings: { run: { softMinutes: 2, softUsd: 0.5 } }, entries: [assistantEntry()] });
	registerSessionFacts(f.pi);
	const liveRun = () => globalThis[Symbol.for('yunus-pi.run.v1')]();
	await f.humanMessage('First.');
	assert.deepEqual(liveRun().limits, { softMinutes: 2, softUsd: 0.5, hardUsd: 75 });
	fs.writeFileSync(path.join(process.env.PI_CODING_AGENT_DIR, 'settings.json'), JSON.stringify({ team: { helper: 'no-provider' } }));
	const [second] = await f.humanMessage('Second.');
	assert.ok(second?.message, 'the message still gets its line');
	assert.deepEqual(liveRun().limits, { softMinutes: 180, softUsd: 15, hardUsd: 75 }, 'a new run starts, on the default checkpoints');
});

test('a child process registers nothing', async () => {
	const saved = process.env.PI_SUBAGENT_CHILD;
	process.env.PI_SUBAGENT_CHILD = '1';
	try {
		const hooks = new Map();
		registerSessionFacts({ on: (name) => hooks.set(name, true), appendEntry() {} });
		assert.equal(hooks.size, 0, 'no handler is registered in a child process');
	} finally {
		if (saved === undefined) delete process.env.PI_SUBAGENT_CHILD;
		else process.env.PI_SUBAGENT_CHILD = saved;
	}
});

test('run checkpoints: on track is one line for the user and nothing for the model; time repeats, spend doubles', async (t) => {
	const clock = { at: Date.UTC(2026, 10, 14, 13, 0, 0) };
	const realNow = Date.now;
	Date.now = () => clock.at;
	t.after(() => { Date.now = realNow; });
	const f = fixture(t, { settings: { run: { softMinutes: 2, softUsd: 0.5 } }, entries: [assistantEntry({ total: 0.01 })], judge: { looping: 0.1, offTrack: 0.1 } });
	registerSessionFacts(f.pi);

	await f.humanMessage('Fix the failing test.');
	f.entries.push(assistantEntry({ total: 0.002 }));
	const call = f.toolResult;

	clock.at += 60_000;
	assert.equal(await call('c1'), undefined);
	assert.equal(f.judged.length, 0, 'no check before a checkpoint');
	await f.emit('input', { source: 'interactive', text: 'Also check Unicode.', streamingBehavior: 'steer' });

	clock.at += 60_000;
	assert.equal(await call('c2'), undefined, 'on track sends nothing to the model');
	assert.equal(f.judged.length, 1);
	assert.match(f.notifications.at(-1).text, /^Checkpoint at \$0\.0020 \/ 2 min: on track \(/);
	assert.ok(JSON.stringify(f.judged[0]).length < 6500);
	assert.match(JSON.stringify(f.judged[0]), /Fix the failing test/, 'the request is in the digest');

	clock.at += 60_000;
	await call('c3');
	assert.equal(f.judged.length, 1, 'the next time checkpoint is another interval away');
	clock.at += 60_000;
	await call('c4');
	assert.equal(f.judged.length, 2, 'time checkpoints repeat every interval');
	assert.equal(f.sent.length, 0, 'nothing ever entered the transcript');

	// Spend checkpoints double: $0.50 first, then $1.00.
	f.entries.push(assistantEntry({ total: 0.6 }));
	await call('c5');
	assert.equal(f.judged.length, 3);
	assert.match(f.notifications.at(-1).text, /^Checkpoint at \$0\.60 \//);
	f.entries.push(assistantEntry({ total: 0.3 }));
	await call('c6');
	assert.equal(f.judged.length, 3, '$0.90 is below the doubled $1.00 checkpoint');
	f.entries.push(assistantEntry({ total: 0.2 }));
	await call('c7');
	assert.equal(f.judged.length, 4, '$1.10 passes it');

	clock.at += 60_000;
	const [next] = await f.humanMessage('Now update the changelog.');
	assert.match(next.message.content, /Last run: \d+ min, \$1\.10\./);
});

test('a course check that finds the run off track steers once, with no mention of time or money', async (t) => {
	const f = fixture(t, { settings: { run: { softMinutes: 0, softUsd: 0.5 } }, entries: [assistantEntry({ total: 0.01 })], judge: { looping: 0.2, offTrack: 0.9 } });
	registerSessionFacts(f.pi);
	await f.humanMessage('Fix the failing test.');
	f.entries.push(assistantEntry({ total: 0.8 }));
	const steer = await f.toolResult('c1');
	assert.match(steer, /^\[harness\] Course check: the recent steps do not seem to serve the request\. Re-read the request and return to what was asked\.$/);
	assert.doesNotMatch(steer, /time|budget|\$|wrap|report what is done/i);
	assert.match(f.notifications.at(-1).text, /^Checkpoint at \$0\.80 \/ \d+ min: off track/);
});

test('a looping run is told to change approach and the user is told it looks stuck', async (t) => {
	const f = fixture(t, { settings: { run: { softMinutes: 0, softUsd: 0 } }, entries: [assistantEntry({ total: 0.01 })], judge: { looping: 0.95, offTrack: 0.3 } });
	registerSessionFacts(f.pi);
	await f.humanMessage('Fix the failing test.');
	let steer;
	for (let i = 0; i < 10; i++) steer = (await f.toolResult(`e${i}`, { isError: true, input: { command: `npm test -- --run ${i}` } })) ?? steer;
	assert.match(steer, /^\[harness\] Course check: 10 tool errors in a row\. Change your approach, or report the blocker if you cannot make progress\.$|^\[harness\] Course check: .*Change your approach/);
	assert.match(f.notifications.at(-1).text, /the run looks stuck/);
	assert.equal(f.judged.length, 1, 'at most one check per ten tool results');
});

test('the same failing call three times calls for an early check, and a failed judgment is on track with its cause', async (t) => {
	const f = fixture(t, { settings: { run: { softMinutes: 0, softUsd: 0 } }, entries: [assistantEntry({ total: 0.01 })] });
	registerSessionFacts(f.pi);
	await f.humanMessage('Fix the failing test.');
	for (let i = 0; i < 3; i++) await f.toolResult(`r${i}`, { isError: true, input: { command: 'make test' } });
	assert.equal(f.sent.length, 0, 'no decision model: nothing goes to the model');
	assert.match(f.notifications.at(-1).text, /^Checkpoint at .*: on track \(no decision model is available\)\.$/);
});

test('a goal that is active owns the checkpoints; the run stays quiet', async (t) => {
	const f = fixture(t, { settings: { run: { softMinutes: 0, softUsd: 0.5 } }, entries: [assistantEntry({ total: 0.01 })], judge: { looping: 0.1, offTrack: 0.1 } });
	registerSessionFacts(f.pi);
	globalThis[Symbol.for('yunus-pi.goal-active.v1')] = () => true;
	t.after(() => { delete globalThis[Symbol.for('yunus-pi.goal-active.v1')]; });
	await f.humanMessage('Fix the failing test.');
	f.entries.push(assistantEntry({ total: 2 }));
	await f.toolResult('c1');
	assert.equal(f.judged.length, 0);
});

test('a limit of 0 is off and is not mentioned', async (t) => {
	const clock = { at: Date.UTC(2026, 10, 14, 13, 0, 0) };
	const realNow = Date.now;
	Date.now = () => clock.at;
	t.after(() => { Date.now = realNow; });

	const usdOnly = fixture(t, { settings: { run: { softMinutes: 0, softUsd: 0.4 } }, entries: [assistantEntry({ total: 0.01 })], judge: { looping: 0, offTrack: 0 } });
	registerSessionFacts(usdOnly.pi);
	await usdOnly.humanMessage('Ship it.');
	usdOnly.entries.push(assistantEntry({ total: 0.5 }));
	clock.at += 60_000;
	assert.equal(await usdOnly.toolResult('c1'), undefined);
	assert.match(usdOnly.notifications.at(-1).text, /^Checkpoint at \$0\.50 \/ 1 min: on track/);

	const off = fixture(t, { settings: { run: { softMinutes: 0, softUsd: 0 } }, entries: [assistantEntry({ total: 0.01 })], judge: { looping: 0, offTrack: 0 } });
	registerSessionFacts(off.pi);
	await off.humanMessage('Work long.');
	off.entries.push(assistantEntry({ total: 1.5 }));
	for (let i = 0; i < 4; i++) {
		clock.at += 5 * 60_000;
		assert.equal(await off.toolResult(`off-${i}`), undefined);
	}
	assert.equal(off.judged.length, 0, 'with both limits off and no trouble, no check is made below the $2 spend-without-progress trigger');
});

test('a gap longer than 10 minutes is idle time, not run time', async (t) => {
	const clock = { at: Date.UTC(2026, 10, 14, 13, 0, 0) };
	const realNow = Date.now;
	Date.now = () => clock.at;
	t.after(() => { Date.now = realNow; });
	const f = fixture(t, { settings: { run: { softMinutes: 2, softUsd: 0 } }, entries: [assistantEntry({ total: 0.01 })] });
	registerSessionFacts(f.pi);
	await f.humanMessage('Start the long job.');
	clock.at += 11 * 60_000;
	assert.equal(await f.toolResult('c1'), undefined, 'the 11-minute gap counts as zero active minutes');
	assert.equal(f.notifications.length, 0);

	clock.at += 119_000;
	await f.toolResult('early');
	assert.equal(f.notifications.length, 0, 'rounded display minutes do not trigger a checkpoint early');
	clock.at += 1000;
	await f.toolResult('c2');
	assert.match(f.notifications.at(-1).text, /^Checkpoint at \$0\.00 \/ 2 min: on track/);
});

test('waiting for the user after the agent stopped is not run time', async (t) => {
	const clock = { at: Date.UTC(2026, 10, 14, 13, 0, 0) };
	const realNow = Date.now;
	Date.now = () => clock.at;
	t.after(() => { Date.now = realNow; });
	const f = fixture(t, { settings: { run: { softMinutes: 0, softUsd: 0 } }, entries: [assistantEntry({ total: 0.01 })] });
	registerSessionFacts(f.pi);
	const liveRun = () => globalThis[Symbol.for('yunus-pi.run.v1')]();
	await f.humanMessage('Count the lines.');
	clock.at += 60_000;
	await f.toolResult('c1');
	await f.emit('agent_end', { type: 'agent_end', messages: [] });

	// Five minutes pass before the next message. A command typed meanwhile
	// (/budget) reads the run as it ended.
	clock.at += 5 * 60_000;
	assert.equal(liveRun().minutes, 1);
	const [next] = await f.humanMessage('Which is the longest?');
	assert.match(next.message.content, /Last run: 1 min\./, 'the five minutes of waiting are not in the run');

	// Work the harness restarts by itself (a goal continuing) counts again from its start.
	clock.at += 60_000;
	await f.toolResult('c2');
	await f.emit('agent_end', { type: 'agent_end', messages: [] });
	clock.at += 3 * 60_000;
	await f.emit('before_agent_start', { type: 'before_agent_start', prompt: 'Continue.', systemPrompt: 'BASE' });
	clock.at += 60_000;
	await f.toolResult('c3');
	assert.equal(liveRun().minutes, 2, 'the pause between two stretches of the same run is left out');
});

test('a message that asks for speed carries one speed note with it', async (t) => {
	const f = fixture(t, { entries: [assistantEntry()] });
	registerSessionFacts(f.pi);
	const [plain] = await f.humanMessage('Add a retry to the uploader.');
	assert.doesNotMatch(plain.message.content, /The user wants speed now/, 'a plain message carries no speed note');

	const [hurry] = await f.humanMessage('Hurry up, this is taking too long.');
	assert.ok(hurry.message.content.endsWith(`\n${HURRY_NOTE}`), 'the speed note goes with the message that asked for speed');

	const [next] = await f.humanMessage('Now update the changelog.');
	assert.doesNotMatch(next.message.content, /The user wants speed now/, 'the note is granted once, with its own message');
});

test('speed detection reads prose in both languages and not a technical term', async () => {
	for (const text of [
		'Please rush, the build is waiting.',
		'Hurry, we ship at noon.',
		'be quick about it',
		'Do this quickly.',
		'Can you go faster?',
		'asap please',
		'This is taking too long.',
		"we don't have all day",
		'there is no time for a survey',
		'acele et',
		'çabuk ol',
		'lütfen hızlı ol',
		'hemen yap',
		'çok uzun sürdü',
		'vakit yok',
		'ACELE ET, HIZLI OL',
		'Please be quicker about the rest.',
		'Do it faster please.',
		'work faster, we are late',
		'finish quickly',
		'quickly please',
		'faster please',
		'Do it as fast as you can.',
		'Hemen hemen bitti ama şimdi hemen yap.',
		"We're in a rush.",
		'We have no time, wrap up.',
		'no time to lose',
	]) assert.equal(hurryRequested(text), true, text);
	for (const text of [
		'Implement a quick sort for the numbers.',
		'Use fast mode for this run.',
		'/fast',
		'Install faster-whisper and use it.',
		'Sort the list and update the README.',
		'```\nmake it faster\n```',
		'Call `faster()` in the loop.',
		// a product described as fast is not a request for the agent to hurry
		'The goal is a fully autonomous terminal tool that does amazing off-site SEO work very quickly and smartly, and checks every claim.',
		'make the engine faster',
		'Make the engine work faster and add a cache.',
		'let users search quickly',
		'Users find the results quickly and the page loads faster.',
		'hemen hemen bitti',
		// a feature that mentions rush or time is not a request for speed
		'add a rush order status to the shop',
		'There is no time zone handling in the scheduler yet.',
		'Users have no time zone setting.',
	]) assert.equal(hurryRequested(text), false, text);
});

test('the Where line goes with the first prompt, then only when it changed', async (t) => {
	const f = fixture(t, { entries: [assistantEntry()] });
	registerSessionFacts(f.pi);
	const where = /\nWhere: /;
	assert.match((await f.humanMessage('One.'))[0].message.content, where, 'the first prompt carries it');
	assert.doesNotMatch((await f.humanMessage('Two.'))[0].message.content, where, 'unchanged: not sent again');
	const other = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-session-facts-moved-'));
	t.after(() => fs.rmSync(other, { recursive: true, force: true }));
	f.ctx.cwd = other;
	assert.match((await f.humanMessage('Three.'))[0].message.content, where, 'a new folder changes the text');
	assert.doesNotMatch((await f.humanMessage('Four.'))[0].message.content, where);
	await f.emit('session_compact', {});
	assert.match((await f.humanMessage('Five.'))[0].message.content, where, 'a compacted history may have dropped it');
	await f.emit('session_start', {});
	assert.match((await f.humanMessage('Six.'))[0].message.content, where, 'a new session starts over');
});

test('the Machine line goes with the first prompt, and comes back after a compaction or a new session', async (t) => {
	const f = fixture(t, { entries: [assistantEntry()] });
	registerSessionFacts(f.pi);
	const machine = /\nMachine: /;
	assert.match((await f.humanMessage('One.'))[0].message.content, machine, 'the first prompt carries it');
	assert.doesNotMatch((await f.humanMessage('Two.'))[0].message.content, machine, 'not sent again');
	await f.emit('session_compact', {});
	assert.match((await f.humanMessage('Three.'))[0].message.content, machine, 'a compacted history may have dropped it');
	assert.doesNotMatch((await f.humanMessage('Four.'))[0].message.content, machine);
	await f.emit('session_start', {});
	assert.match((await f.humanMessage('Five.'))[0].message.content, machine, 'a new session starts over');
	await f.emit('session_switch', {});
	assert.match((await f.humanMessage('Six.'))[0].message.content, machine, 'so does a switch');
});

test('a hurry steer into a running run sends the speed note once', async (t) => {
	const f = fixture(t, { entries: [assistantEntry()] });
	registerSessionFacts(f.pi);

	// The run started with a plain message; the user then steers speed into it.
	const [first] = await f.humanMessage('Add a retry to the uploader.');
	assert.doesNotMatch(first.message.content, /The user wants speed now/);
	const steer = async (text) => {
		const before = f.sent.length;
		const responses = await f.emit('input', { type: 'input', text, source: 'interactive', streamingBehavior: 'steer' });
		assert.equal(responses.length, 0, 'the input handler alters nothing');
		const made = f.sent.length - before;
		if (made > 0) {
			assert.equal(made, 1, 'one note, as its own message');
			const { message, options } = f.sent.at(-1);
			assert.deepEqual({ customType: message.customType, display: message.display, options }, { customType: 'session-hurry', display: false, options: { deliverAs: 'steer' } });
			return message.content;
		}
		return undefined;
	};
	assert.equal(await steer('be quick'), HURRY_NOTE);
	assert.equal(await steer('also be quick'), undefined, 'a second hurry steer in the same run sends nothing more');
	assert.equal(await steer('also fix the footer'), undefined, 'a plain steer sends nothing');

	// An input with no streamingBehavior starts a run of its own: the run path
	// carries the note, and the steer path does not send it again.
	const beforeNewRun = f.sent.length;
	const [replies] = await f.humanMessage('hurry, one more thing');
	assert.ok(replies.message.content.endsWith(`\n${HURRY_NOTE}`), 'a run-starting hurry still carries the note');
	assert.equal(f.sent.length, beforeNewRun, 'no steer note for a run that started with hurry');
	assert.equal(await steer('be quick'), undefined, 'the note already went with this run');

	// Once the run ends, a new one may be hurried by a steer again.
	await f.emit('agent_end', { type: 'agent_end', messages: [] });
	await f.emit('input', { type: 'input', text: 'Next thing.', source: 'interactive' });
	assert.equal(await steer('hurry up'), HURRY_NOTE, 'a later run can be steered into speed again');
});

test('rpc is the user’s own message; other sources are not steered into speed', async (t) => {
	const f = fixture(t, { entries: [assistantEntry()] });
	registerSessionFacts(f.pi);
	await f.humanMessage('Fix the failing test.');
	const rpc = fixture(t, { entries: [assistantEntry()] });
	registerSessionFacts(rpc.pi);
	await rpc.humanMessage('Fix the failing test.');
	await rpc.emit('input', { type: 'input', text: 'be quick', source: 'rpc', streamingBehavior: 'steer' });
	assert.equal(rpc.sent.length, 1);
	assert.equal(rpc.sent[0].message.content, HURRY_NOTE);
	assert.deepEqual(rpc.sent[0].options, { deliverAs: 'steer' });

	await f.emit('input', { type: 'input', text: 'be quick', source: 'extension', streamingBehavior: 'steer' });
	assert.equal(f.sent.length, 0, 'a harness message is not the user asking for speed');

	await f.emit('input', { type: 'input', text: 'be quick', source: 'interactive' });
	assert.equal(f.sent.length, 0, 'without streamingBehavior the run path carries it, not the steer path');
});

test('/budget prints the live run line', async (t) => {
	const clock = { at: Date.UTC(2026, 10, 14, 13, 0, 0) };
	const realNow = Date.now;
	Date.now = () => clock.at;
	t.after(() => { Date.now = realNow; });
	const { default: registerCostGovernor } = await import(pathToFileURL(path.join(root, 'agent/extensions/cost-governor.ts')).href);
	const budgetLine = async (settings) => {
		clock.at = Date.UTC(2026, 10, 14, 13, 0, 0);
		const f = fixture(t, { settings, entries: [assistantEntry({ total: 0.01 })] });
		registerSessionFacts(f.pi);
		const commands = new Map();
		f.pi.registerCommand = (name, options) => commands.set(name, options);
		registerCostGovernor(f.pi);
		for (const handler of f.hooks.get('session_start') ?? []) await handler({ type: 'session_start' }, f.ctx);
		await f.humanMessage('Fix it.');
		f.entries.push(assistantEntry({ total: 0.001 }));
		clock.at += 60_000;
		await f.toolResult('c1');
		await commands.get('budget').handler('', f.ctx);
		const report = f.notifications.at(-1)?.text ?? '';
		assert.match(report, /Cost governor/, '/budget still reports the session');
		return report;
	};
	assert.match(await budgetLine({ run: { softMinutes: 2, softUsd: 0.5 } }), /Run: 1 min, \$0\.001 of 2 min \/ \$0\.50/);
	assert.match(await budgetLine({ run: { softMinutes: 2, softUsd: 0 } }), /Run: 1 min, \$0\.001 of 2 min\n/);
	assert.match(await budgetLine({ run: { softMinutes: 0, softUsd: 0 } }), /Run: 1 min, \$0\.001\n/, 'the run line drops the budget part when both limits are off');
	assert.match(await budgetLine({ run: { softMinutes: 0, softUsd: 0.0015 } }), /Run: 1 min, \$0\.001 of \$0\.0015\n/, 'a limit below one cent is shown as it was set');
});

test('a flat-plan response neither hides metered spend nor consumes the dollar budget', async (t) => {
	const billed = assistantEntry({ total: 0.002 });
	const flat = assistantEntry({ total: 1000 });
	flat.message.usage.cost.billing = 'subscription';
	const f = fixture(t, { entries: [billed, flat] });
	registerSessionFacts(f.pi);
	const commands = new Map();
	f.pi.registerCommand = (name, options) => commands.set(name, options);
	const { default: registerCostGovernor } = await import(pathToFileURL(path.join(root, 'agent/extensions/cost-governor.ts')).href);
	registerCostGovernor(f.pi);
	await f.emit('session_start', { type: 'session_start' });
	const [facts] = await f.humanMessage('Check the build.');
	assert.match(facts.message.content, /Session: \$0\.002,/);
	await commands.get('budget').handler('', f.ctx);
	assert.match(f.notifications.at(-1).text, /Cost split:.* · total \$0\.0020/);
	assert.doesNotMatch(f.notifications.at(-1).text, /economy mode.*\nRun:/);
});

test('a request that names a subject gets the installed guides that match it, once and stored', async (t) => {
	const skills = [
		{ name: 'motion-graphics-production', description: 'Produce timed motion graphics for video, including title sequences, kinetic typography, lower thirds, explainers and audio-reactive visuals.', filePath: '/fixture/skills/motion-graphics-production/SKILL.md' },
		{ name: 'video-captions', description: 'Burn captions into video and check their timing.', filePath: '/fixture/skills/video-captions/SKILL.md' },
		{ name: 'database-migration', description: 'Plan schema migrations for a relational database.', filePath: '/fixture/skills/database-migration/SKILL.md' },
		{ name: 'git-github', description: 'Commit discipline, push rules and pull requests.', filePath: '/fixture/skills/git-github/SKILL.md' },
	];
	const f = fixture(t, { entries: [assistantEntry()] });
	registerSessionFacts(f.pi);
	const ask = async (text) => {
		await f.emit('input', { type: 'input', text, source: 'interactive' });
		const [reply] = await f.emit('before_agent_start', { type: 'before_agent_start', prompt: text, systemPrompt: 'BASE', systemPromptOptions: { skills } });
		return reply.message.content;
	};
	const withLine = await ask('Make a motion graphics video with kinetic typography and captions for the launch.');
	const lines = withLine.split('\n');
	assert.match(lines[1], /^Where: /, 'the Where line follows the time');
	if (lines[2].startsWith('Machine: ')) lines.splice(2, 1);
	assert.equal(lines[2], 'Guides that match this request (read the ones that bear on it before choosing the approach): motion-graphics-production: Produce timed motion graphics for video, including title sequences, kinetic typography, lower thirds,… (/fixture/skills/motion-graphics-production/SKILL.md); video-captions: Burn captions into video and check their timing. (/fixture/skills/video-captions/SKILL.md)', 'a long description is clipped at a word, a short one kept whole');
	assert.doesNotMatch(withLine, /database-migration|git-github/, 'only skills that bear on the request');

	for (const plain of ['be quick', 'commit and push', 'why did that test fail?', 'thanks', 'continue']) {
		assert.doesNotMatch(await ask(plain), /Guides that match/, plain);
	}
});

test('a goal kickoff is matched on the goal sentence, not its criteria and standards', async (t) => {
	const skills = [
		{ name: 'motion-graphics-production', description: 'Produce timed motion graphics for video, including kinetic typography.', filePath: '/fixture/skills/motion-graphics-production/SKILL.md' },
		{ name: 'database-migration', description: 'Plan schema migrations for a relational database with rollback checks.', filePath: '/fixture/skills/database-migration/SKILL.md' },
	];
	const f = fixture(t, { entries: [assistantEntry()] });
	registerSessionFacts(f.pi);
	const kickoff = (sentence, criteria) => `[goal-tracked gmx1] Goal: ${sentence}\n\nAcceptance criteria (refine with goal({action:"criteria", items:[…]}) if they miss something; keep it to what the user asked):\n- C1: ${criteria}\n- V: Result checked end to end.\n\nWork autonomously until all are verified with evidence.\n\nStandards: before starting, adopt each one this goal's work calls for.\n- video: a finished video with motion graphics and kinetic typography`;
	const ask = async (text) => {
		await f.emit('input', { type: 'input', text, source: 'interactive' });
		const [reply] = await f.emit('before_agent_start', { type: 'before_agent_start', prompt: text, systemPrompt: 'BASE', systemPromptOptions: { skills } });
		return reply.message.content;
	};
	const sentence = 'Plan the database migration with a rollback';
	const matched = await ask(kickoff(sentence, sentence));
	assert.match(matched, /Guides that match this request .*: database-migration: /);
	assert.doesNotMatch(matched, /motion-graphics-production/, 'the standards text about video does not pick a video guide');
	const other = 'rename the uploader retry settings';
	assert.doesNotMatch(await ask(kickoff(other, `${other}; a motion graphics video with kinetic typography`)), /Guides that match/, 'a criterion that mentions video is not the request');
});

// --- the ChatGPT quota --------------------------------------------------

const codexToken = `e30.${Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'acct-facts' } })).toString('base64url')}.sig`;
const codexModel = { provider: 'openai-codex', id: 'gpt-6-astra' };
const quotaFile = () => path.join(process.env.PI_CODING_AGENT_DIR, 'codex-usage.json');
/** The usage endpoint answers with `used` percent of the week; every request is counted. */
function usageEndpoint(t, used) {
	const saved = globalThis.fetch;
	const requests = [];
	globalThis.fetch = async (url) => {
		requests.push(String(url));
		return { ok: true, status: 200, text: async () => JSON.stringify({ rate_limit: { primary_window: { used_percent: used, limit_window_seconds: 604_800, reset_after_seconds: 100 } } }) };
	};
	t.after(() => { globalThis.fetch = saved; });
	return requests;
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 60));

test('the skills reminder replaces the read-the-guides line only where the skills tool exists, and only when a guide matched', () => {
	const base = { now: new Date(0), zone: 'UTC', guides: [{ name: 'sample', description: 'guide', file: '/sample/SKILL.md' }] };
	assert.match(sessionFactsText(base), /read the ones that bear on it/);
	const text = sessionFactsText({ ...base, skillsAvailable: true });
	assert.match(text, /look up fitting skills with the skills tool \(suggest, search, compare\)\. Skills suggests looking at: sample\./);
	assert.match(text, /ideas to weigh, not orders/);
	assert.doesNotMatch(text, /read the ones that bear on it|SKILL\.md/);
	assert.doesNotMatch(sessionFactsText({ now: new Date(0), zone: 'UTC', skillsAvailable: true }), /skills tool/, 'no match, no reminder line on every message');
});

test('the facts line says how much of the ChatGPT week is used, and what this session added', () => {
	const input = { now: new Date('2026-11-27T10:00:00Z'), zone: 'UTC', usd: 0.5, lastRun: { minutes: 3 }, quota: 'GPT quota: 18% of the week used, this session +2' };
	assert.match(sessionFactsText(input), /Last run: 3 min\. GPT quota: 18% of the week used, this session \+2\.$/);
	assert.doesNotMatch(sessionFactsText({ ...input, quota: undefined }), /GPT quota/);
});

test('a session on the subscription reads the week at its start and states it with each human message', async (t) => {
	const requests = usageEndpoint(t, 12);
	const f = fixture(t, { settings: { team: { helper: 'openai-codex/gpt-6-astra' } } });
	f.ctx.modelRegistry = { getAvailable: () => [codexModel], getApiKeyAndHeaders: async () => ({ ok: true, apiKey: codexToken }), isUsingOAuth: () => true };
	registerSessionFacts(f.pi);
	await f.emit('session_start', { type: 'session_start', reason: 'startup' });
	await settle();
	assert.equal(requests.length, 1, 'one reading at the start');
	const [first] = await f.humanMessage('Plan the migration.');
	assert.match(first.message.content, /Now: .*\n?.*GPT quota: 12% of the week used\./s);
	assert.doesNotMatch(first.message.content, /this session/, 'nothing added yet');

	// Quota spent since the start: the next message states the session's share.
	const written = JSON.parse(fs.readFileSync(quotaFile(), 'utf8'));
	written.last = { ...written.last, weeklyPercent: 15, at: Date.now() };
	fs.writeFileSync(quotaFile(), JSON.stringify(written));
	const [second] = await f.humanMessage('Go on.');
	assert.match(second.message.content, /GPT quota: 15% of the week used, this session \+3\./);
	f.store(second.message);
	assert.equal(sessionEntryToContextMessages(f.stored()[0])[0].content, second.message.content, 'stored once, replayed as written');
});

test('the default completion judge uses the subscription even with a metered helper', async t => {
	const requests = usageEndpoint(t, 12);
	const f = fixture(t, { settings: { team: { helper: 'deepseek/flash' } } });
	f.ctx.modelRegistry = { getAvailable: () => [codexModel], getApiKeyAndHeaders: async () => ({ ok: true, apiKey: codexToken }), isUsingOAuth: () => true };
	registerSessionFacts(f.pi);
	await f.emit('session_start', { type: 'session_start', reason: 'startup' });
	await settle();
	assert.equal(requests.length, 1);
	const [first] = await f.humanMessage('Plan the migration.');
	assert.match(first.message.content, /GPT quota: 12%/);
});

test('a session that never uses the subscription says nothing about it and asks no one', async (t) => {
	const requests = usageEndpoint(t, 12);
	const f = fixture(t, { settings: { team: { helper: 'deepseek/flash', judge: 'inherit' } } });
	f.ctx.modelRegistry = { getAvailable: () => [codexModel], getApiKeyAndHeaders: async () => ({ ok: true, apiKey: codexToken }), isUsingOAuth: () => true };
	fs.writeFileSync(quotaFile(), JSON.stringify({ last: { weeklyPercent: 40, limitReached: false, at: Date.now() }, sessions: {} }));
	registerSessionFacts(f.pi);
	await f.emit('session_start', { type: 'session_start', reason: 'startup' });
	const [first] = await f.humanMessage('Plan the migration.');
	await settle();
	assert.doesNotMatch(first.message.content, /GPT quota/);
	assert.equal(requests.length, 0);
});

test('without a ChatGPT login the line stays quiet even when the team names a subscription model', async (t) => {
	const requests = usageEndpoint(t, 12);
	const f = fixture(t, { settings: { team: { advisor: 'openai-codex/gpt-6-astra' } } });
	registerSessionFacts(f.pi);
	await f.emit('session_start', { type: 'session_start', reason: 'startup' });
	const [first] = await f.humanMessage('Plan the migration.');
	await settle();
	assert.doesNotMatch(first.message.content, /GPT quota/);
	assert.equal(requests.length, 0);
});

test('a demand steered into a running run gets its guides once, and only the ones not named yet', async (t) => {
	const skills = [
		{ name: 'motion-graphics-production', description: 'Produce timed motion graphics for video, including title sequences, kinetic typography and explainers.', filePath: '/fixture/skills/motion-graphics-production/SKILL.md' },
		{ name: 'database-migration', description: 'Plan schema migrations for a relational database, with rollback and backfill steps.', filePath: '/fixture/skills/database-migration/SKILL.md' },
	];
	const f = fixture(t, { entries: [assistantEntry()] });
	registerSessionFacts(f.pi);
	await f.emit('input', { type: 'input', text: 'Plan the database schema migration with a rollback.', source: 'interactive' });
	const [reply] = await f.emit('before_agent_start', { type: 'before_agent_start', prompt: 'Plan the database schema migration with a rollback.', systemPrompt: 'BASE', systemPromptOptions: { skills } });
	assert.match(reply.message.content, /database-migration/);
	const steer = async (text) => {
		const before = f.sent.length;
		await f.emit('input', { type: 'input', text, source: 'interactive', streamingBehavior: 'steer' });
		return f.sent.slice(before);
	};
	const added = await steer('also make a motion graphics video with kinetic typography for the launch');
	assert.equal(added.length, 1);
	assert.deepEqual({ customType: added[0].message.customType, display: added[0].message.display, options: added[0].options }, { customType: 'session-steer-guides', display: false, options: { deliverAs: 'steer' } });
	assert.match(added[0].message.content, /^Guides that match what the user just added .*motion-graphics-production: .*\(\/fixture\/skills\/motion-graphics-production\/SKILL\.md\)$/);
	assert.doesNotMatch(added[0].message.content, /database-migration/);
	assert.equal((await steer('and the motion graphics video needs kinetic typography in the intro too')).length, 0, 'a guide is named once');
	assert.equal((await steer('also the database schema migration needs a backfill')).length, 0, 'the guide the run started with is not repeated');
	assert.equal((await steer('ok thanks')).length, 0, 'a steer with no subject sends nothing');
});
