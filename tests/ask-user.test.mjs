import test from 'node:test';
import assert from 'node:assert/strict';
import askUserExtension from '../agent/extensions/ask-user.ts';
import { autoSeconds, autoAcceptedMessage, childAcceptedMessage, unattendedMessage, parseQuestion, askThroughDialog, DISMISSED_MESSAGE } from '../agent/extensions/lib/ask-user.ts';

const options = [{ label: 'Keep the cache', description: 'Leave the prompt alone' }, { label: 'Rebuild it' }, { label: 'Skip' }];

function harness({ select, hasUI = true, child = false, auto, noSelect = false } = {}) {
	const tools = new Map();
	askUserExtension({ registerTool: tool => void tools.set(tool.name, tool) });
	const calls = [];
	const ctx = { hasUI, ui: noSelect ? {} : { select: (...args) => { calls.push(args); return select(...args); } } };
	const saved = { child: process.env.PI_SUBAGENT_CHILD, auto: process.env.PI_QUESTION_AUTO_S };
	const restore = () => {
		for (const [key, value] of [['PI_SUBAGENT_CHILD', saved.child], ['PI_QUESTION_AUTO_S', saved.auto]]) {
			if (value === undefined) delete process.env[key]; else process.env[key] = value;
		}
	};
	return {
		calls, tool: tools.get('ask_user'),
		run: async (params = { question: 'Which?', options }) => {
			if (child) process.env.PI_SUBAGENT_CHILD = '1'; else delete process.env.PI_SUBAGENT_CHILD;
			if (auto === undefined) delete process.env.PI_QUESTION_AUTO_S; else process.env.PI_QUESTION_AUTO_S = String(auto);
			try { return await tools.get('ask_user').execute('c1', params, undefined, undefined, ctx); } finally { restore(); }
		},
	};
}
const text = result => result.content[0].text;

test('tool result carries the question and all five outcomes', async () => {
  for (const [outcome, settings] of [
    ['chosen', { select: dialog(lines => lines[0]) }],
    ['auto', { select: dialog(), auto: 0.01 }],
    ['dismissed', { select: async () => undefined }],
    ['unattended', { hasUI: false }],
    ['child', { child: true }],
  ]) {
    const result = await harness(settings).run();
    assert.deepEqual(result.details, { outcome, question: 'Which?' });
  }
});
/** A dialog that honours its timeout like both real ones: it resolves undefined when time is up. */
const dialog = answer => (title, lines, opts) => new Promise(resolve => {
	if (answer) return void setTimeout(() => resolve(answer(lines)), 5);
	if (opts?.timeout) setTimeout(() => resolve(undefined), opts.timeout);
});

test('the auto-accept time is 60 s, PI_QUESTION_AUTO_S changes it and 0 switches it off', () => {
	assert.equal(autoSeconds({}), 60);
	assert.equal(autoSeconds({ PI_QUESTION_AUTO_S: '15' }), 15);
	assert.equal(autoSeconds({ PI_QUESTION_AUTO_S: '0' }), 0);
	assert.equal(autoSeconds({ PI_QUESTION_AUTO_S: 'x' }), 60);
	assert.equal(autoSeconds({ PI_QUESTION_AUTO_S: '-1' }), 60);
});

test('the tool offers two to four options and the recommended one is the first', () => {
	const { tool } = harness();
	const schema = tool.parameters.properties.options;
	assert.equal(schema.minItems, 2);
	assert.equal(schema.maxItems, 4);
	assert.equal(parseQuestion({ question: 'q', options: [{ label: 'a' }] }).error, 'ask_user needs 2 to 4 options; got 1.');
	assert.match(parseQuestion({ question: 'q', options: [{ label: 'a' }, { label: 'A' }] }).error, /Two options/);
	assert.match(parseQuestion({ question: ' ', options }).error, /needs a question/);
	assert.match(parseQuestion({ question: 'q', options: [{ label: 'a' }, { label: '' }] }).error, /needs a label/);
});

test('the user picks an option: the pick comes back and the dialog was shown with the timer and the recommended mark', async () => {
	const h = harness({ select: dialog(lines => lines[1]) });
	const result = await h.run();
	assert.equal(text(result), 'The user chose "Rebuild it".');
	const [title, lines, opts] = h.calls[0];
	assert.match(title, /^Which\?\nNo reply within 60 s accepts "Keep the cache"\.$/);
	assert.deepEqual(lines, ['Keep the cache (Recommended) - Leave the prompt alone', 'Rebuild it', 'Skip']);
	assert.equal(opts.timeout, 60_000);
});

test('no answer in time: the recommended option is accepted with the exact sentence', async () => {
	const h = harness({ select: dialog(), auto: 0.05 });
	const result = await h.run();
	assert.equal(text(result), autoAcceptedMessage(0.05, 'Keep the cache'));
	assert.equal(text(result), 'No answer within 0.05 s: the recommended option "Keep the cache" was accepted automatically. It is not the user\'s approval for anything irreversible or outward-facing (deleting, sending, publishing, paying, changing access): leave such steps undone and name them in the report. Everything else is still owed in full: finish the whole task on this choice to the standard an expert would ship, and say in the report what you chose.');
	assert.equal(result.isError, undefined);
});

test('the user closes the dialog before the time is up: nothing is taken as chosen', async () => {
	const h = harness({ select: async () => undefined });
	assert.equal(text(await h.run()), DISMISSED_MESSAGE);
});

test('with the timer off the dialog gets no timeout', async () => {
	const h = harness({ select: dialog(lines => lines[0]), auto: 0 });
	assert.equal(text(await h.run()), 'The user chose "Keep the cache".');
	assert.equal('timeout' in h.calls[0][2], false);
});

test('without a UI the recommended option is taken at once, the model is told nobody was asked, and no time is claimed', async () => {
	const headless = harness({ hasUI: false, select: () => assert.fail('no dialog') });
	assert.equal(text(await headless.run()), unattendedMessage('Keep the cache'));
	const bare = harness({ noSelect: true, auto: 0 });
	const message = text(await bare.run());
	assert.equal(message, unattendedMessage('Keep the cache'));
	assert.doesNotMatch(message, /\d+ s\b|within/);
});

test('two options that would show the same row are refused: "A" first reads "A (Recommended)"', () => {
	assert.match(parseQuestion({ question: 'q', options: [{ label: 'A' }, { label: 'A (Recommended)' }] }).error, /exactly like another/);
	assert.deepEqual(parseQuestion({ question: 'q', options: [{ label: 'A' }, { label: 'B (Recommended)' }] }).options.map(o => o.label), ['A', 'B (Recommended)']);
});

test('a setting of a fraction of a millisecond is still a timer, only 0 is never', () => {
	assert.equal(autoSeconds({ PI_QUESTION_AUTO_S: '0.0001' }), 0.001);
	assert.equal(autoSeconds({ PI_QUESTION_AUTO_S: '0' }), 0);
});

test('closing a one-second question straight away is a dismissal, not the timeout', async () => {
	let clock = 1_000;
	const ui = { select: async () => { clock += 10; return undefined; } };
	assert.equal(await askThroughDialog(ui, { question: 'q', options: [{ label: 'a' }, { label: 'b' }] }, 1, undefined, () => clock), DISMISSED_MESSAGE);
	const late = { select: async () => { clock += 1_000; return undefined; } };
	assert.equal(await askThroughDialog(late, { question: 'q', options: [{ label: 'a' }, { label: 'b' }] }, 1, undefined, () => clock), autoAcceptedMessage(1, 'a'));
});

test('a child agent is told it took the recommended option, claims no wait, and nobody is asked', async () => {
	const child = harness({ child: true, select: () => assert.fail('no dialog') });
	const message = text(await child.run());
	assert.equal(message, childAcceptedMessage('Keep the cache'));
	assert.equal(message, 'Child agents do not ask the user: the recommended option "Keep the cache" was taken. It is not the user\'s approval for anything irreversible or outward-facing (deleting, sending, publishing, paying, changing access): leave such steps undone and name them in the report. Everything else is still owed in full: finish the whole task on this choice to the standard an expert would ship, and say in the report what you chose.');
	assert.doesNotMatch(message, /\d+ s\b|within/);
	assert.equal(child.calls.length, 0);
});

test('a bad call is refused, and the dialog runs as a barrier among the response\'s other tool calls', async () => {
	const h = harness({ select: dialog(lines => lines[0]) });
	const bad = await h.run({ question: 'q', options: [{ label: 'only' }] });
	assert.equal(bad.isError, true);
	assert.equal(h.tool.executionMode, 'sequential');
});

test('duplicate questions in one run reuse the prior answer, and per-run cap resets on new user input', async () => {
	const prev = process.env.PI_ASK_USER_MAX_PER_RUN;
	process.env.PI_ASK_USER_MAX_PER_RUN = '2';
	try {
		const handlers = new Map();
		let registered;
		const pi = {
			registerTool(t) { registered = t; },
			on(name, fn) { handlers.set(name, [...(handlers.get(name) ?? []), fn]); },
		};
		askUserExtension(pi);
		let dialogCalls = 0;
		const ctx = {
			hasUI: true,
			ui: {
				select: async (_title, lines) => {
					dialogCalls++;
					return lines[0];
				},
			},
		};
		const q1 = { question: 'Keep cache?', options: [{ label: 'Keep' }, { label: 'Drop' }] };
		const first = await registered.execute('1', q1, undefined, undefined, ctx);
		assert.equal(first.details.outcome, 'chosen');
		const dup = await registered.execute('2', { question: '  Keep   cache? ', options: [{ label: 'Keep' }, { label: 'Drop' }] }, undefined, undefined, ctx);
		assert.equal(dup.details.outcome, 'duplicate');
		assert.equal(dialogCalls, 1);
		const caseDiff = await registered.execute('2b', { question: 'keep cache?', options: [{ label: 'Keep' }, { label: 'Drop' }] }, undefined, undefined, ctx);
		assert.equal(caseDiff.details.outcome, 'chosen', 'case-sensitive questions must not collide');
		assert.equal(dialogCalls, 2);

		const capped = await registered.execute('4', { question: 'Third question?', options: [{ label: 'A' }, { label: 'B' }] }, undefined, undefined, ctx);
		assert.equal(capped.details.outcome, 'capped');
		assert.match(capped.content[0].text, /Per-run question limit \(2\) reached/);
		assert.equal(dialogCalls, 2);

		for (const fn of handlers.get('input') ?? []) fn({ source: 'user' });
		const afterReset = await registered.execute('5', { question: 'Fresh run question?', options: [{ label: 'A' }, { label: 'B' }] }, undefined, undefined, ctx);
		assert.equal(afterReset.details.outcome, 'chosen');
		assert.equal(dialogCalls, 3);
	} finally {
		if (prev === undefined) delete process.env.PI_ASK_USER_MAX_PER_RUN;
		else process.env.PI_ASK_USER_MAX_PER_RUN = prev;
	}
});
