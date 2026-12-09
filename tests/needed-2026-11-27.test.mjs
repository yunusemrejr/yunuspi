import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// 27 Nov 2026: the needed check kept the last typed message as the request, so "ok" or "continue" became the request
// Jev was asked about; its text cleaner dropped code like Map<string, number>; and the subagent extension's exit hooks
// were guarded by module state that a reload resets, so a second SIGINT handler made Ctrl+C a no-op.

process.env.PI_JEV = 'off';

const root = path.resolve(import.meta.dirname, '..');
const load = (file) => import(pathToFileURL(path.join(root, 'agent/extensions', file)).href);
const { Needed, plain, neededNote } = await load('lib/needed.ts');
const { installLeavingHooks } = await load('pi-subagents/src/extension/index.ts');

const read = (file) => ({ toolName: 'read', input: { path: file }, isError: false });
const LATER = 'Later messages from the user, oldest first; a later one overrides the task above and any earlier message wherever they conflict:';
const LONG_MAIN = Array.from({ length: 20 }, (_, i) => read(`src/mod${i % 4}/file${i}.ts`));

function rig() {
	const asked = [];
	const needed = new Needed({ worker: false, now: () => 1_000_000, ask: async (state) => { asked.push(state); return 0.9; } });
	return { needed, asked, feed: async (events) => { let note = ''; for (const event of events) note = (await needed.observe(event, '/work/app')) || note; return note; } };
}

test('an acknowledgement or continue keeps the request and the check running', async () => {
	for (const reply of ['ok', 'Continue.', 'yes', 'go on', 'ok, thanks', 'tamam', 'Devam', 'devam et', 'evet', 'Tamam, devam']) {
		const { needed, asked, feed } = rig();
		needed.request('Fix the failing login test in src/auth');
		await feed(LONG_MAIN.slice(0, 10));
		needed.request(reply);
		const note = await feed(LONG_MAIN.slice(10));
		assert.equal(asked.length, 1, `${reply}: steps were not reset`);
		assert.equal(asked[0].request, 'Fix the failing login test in src/auth', reply);
		assert.match(note, /The request: «Fix the failing login test in src\/auth»/, reply);
	}
});

test('a message longer than the request is a new task and replaces it', async () => {
	for (const next of ['Now add a flag to the login form and test it', 'Also update the README and the changelog for this release', 'ok now fix the login page and its tests']) {
		const { needed, asked, feed } = rig();
		needed.request('Fix the failing login test in src/auth');
		needed.request(next);
		await feed(LONG_MAIN);
		assert.equal(asked[0].request, next);
	}
});

test('a short follow-up is added to the request and shown after it; the steps are not reset', async () => {
	const { needed, asked, feed } = rig();
	needed.request('Produce a 30 minute product video with narration, captions and a final mix');
	await feed(LONG_MAIN.slice(0, 10));
	needed.request('you can use speech models via openrouter');
	const note = await feed(LONG_MAIN.slice(10));
	assert.equal(asked.length, 1, 'the earlier steps still count');
	assert.equal(asked[0].request, `Produce a 30 minute product video with narration, captions and a final mix\n${LATER}\n- "you can use speech models via openrouter"`);
	assert.match(note, /The request: «Produce a 30 minute product video[^»]*», with the person's later messages: «you can use speech models via openrouter»\. Your last steps/);
});

test('only the last five later messages are kept, oldest first, each shortened, with or without a goal', async () => {
	for (const goal of [undefined, 'Produce a 30 minute product video with narration, captions and a final mix, delivered as one file']) {
		const { needed, asked, feed } = rig();
		if (goal) needed.standing(goal); else needed.request('Produce a 30 minute product video with narration, captions and a final mix. '.repeat(5));
		for (const hint of ['one', 'two', 'three', 'four', 'five', 'six', 'x'.repeat(300)]) needed.request(hint);
		await feed(LONG_MAIN);
		const [, label, ...lines] = asked[0].request.split('\n');
		assert.equal(label, LATER);
		assert.deepEqual(lines.map((line) => line.length > 100 ? 'long' : line), ['- "three"', '- "four"', '- "five"', '- "six"', 'long']);
		assert.ok(lines[4].length <= 168, 'a long message is cut');
	}
});

test('a redirect typed after the task reaches the judge as the latest message', async () => {
	const { needed, asked, feed } = rig();
	needed.request('Rewrite the pricing page copy and update the screenshots in docs/pricing');
	needed.request('stop that, fix login instead');
	await feed(LONG_MAIN);
	assert.match(asked[0].request, new RegExp(`${LATER}\\n- "stop that, fix login instead"$`));
});

test('sizes are compared before clipping: a longer task replaces a long one, a shorter one is only a message', async () => {
	const first = 'a'.repeat(1300).replace(/a{10}/g, 'word ');
	const longer = 'b'.repeat(1500).replace(/b{10}/g, 'bird ');
	const shorter = 'c'.repeat(1250).replace(/c{10}/g, 'card ');
	{
		const { needed, asked, feed } = rig();
		needed.request(first);
		needed.request(longer);
		await feed(LONG_MAIN);
		assert.ok(asked[0].request.startsWith('bird '), 'the 1,500-character task is the request');
		assert.ok(!asked[0].request.includes(LATER));
	}
	{
		const { needed, asked, feed } = rig();
		needed.request(first);
		needed.request(shorter);
		await feed(LONG_MAIN);
		assert.ok(asked[0].request.startsWith('word '), 'the 1,250-character message is added to it');
		assert.ok(asked[0].request.includes(LATER));
	}
});

test('a goal that was remembered is adopted again after the check was ended', async () => {
	const { needed, asked, feed } = rig();
	needed.standing('Fix login');
	needed.end();
	needed.standing('Fix login');
	await feed(LONG_MAIN);
	assert.equal(asked[0].request, 'Fix login');
});

test('a live goal is the request; later typed messages are added to it and a /goal line is no message', async () => {
	const { needed, asked, feed } = rig();
	needed.request('Fix the typo');
	needed.standing('Produce a 30 minute product video with narration, captions and a final mix');
	needed.request('/goal status');
	needed.request('you can use speech models via openrouter');
	needed.request('A new longer task: rewrite the whole renderer in another language, with tests');
	await feed(LONG_MAIN);
	assert.equal(asked[0].request, `Produce a 30 minute product video with narration, captions and a final mix\n${LATER}\n- "you can use speech models via openrouter"\n- "A new longer task: rewrite the whole renderer in another language, with tests"`);
	needed.standing('Produce a 30 minute product video with narration, captions and a final mix');
	assert.equal(asked.length, 1, 'the same goal does not start the check over');
	needed.standing(undefined);
	needed.request('ok');
	assert.equal(asked.length, 1, 'a goal that ends leaves its text as the request');
	needed.standing('A different goal');
	await feed(LONG_MAIN);
	assert.equal(asked[1].request, 'A different goal', 'a new goal starts the check over, without the earlier additions');
});

test('a /goal line is no request without a goal either, and a worker has no goal', async () => {
	const { needed, asked, feed } = rig();
	needed.request('/goal build the thing');
	assert.equal(await feed(LONG_MAIN), '');
	assert.equal(asked.length, 0);
	const worker = new Needed({ worker: true, now: () => 1_000_000, ask: async (state) => { asked.push(state); return 0.9; } });
	worker.request('Rename the exports in src/api');
	worker.standing('A goal that is none of its business');
	for (const event of LONG_MAIN) await worker.observe(event, '/work/app');
	assert.equal(asked[0].request, 'Rename the exports in src/api');
});

test('the judge sees how many times a step came up in the window', async () => {
	const { needed, asked, feed } = rig();
	needed.request('Fix the failing login test in src/auth');
	const shot = { toolName: 'bash', input: { command: './run-shot.sh /tmp/a.png' }, isError: false };
	const same = (i) => read(`src/auth/file${i}.ts`);
	await feed([same(0), shot, same(1), shot, same(2), shot]);
	assert.equal(asked.length, 1);
	const lines = asked[0].recentSteps.split('\n');
	assert.equal(lines.filter((line) => /run-shot\.sh .*\(3 of the last 6 steps\)$/.test(line)).length, 3);
	assert.ok(lines.filter((line) => /file\d+\.ts/.test(line)).every((line) => !/\(\d+ of the last/.test(line)), 'a step seen once carries no count');
});

test('an acknowledgement as the very first message sets no request', async () => {
	const { needed, asked, feed } = rig();
	needed.request('ok');
	assert.equal(await feed(LONG_MAIN), '');
	assert.equal(asked.length, 0);
});

test('plain strips harness frame tags and leaves code-like angle brackets alone', () => {
	assert.equal(plain('use Map<string, number> and a<b && c>d'), 'use Map<string, number> and a<b && c>d');
	assert.equal(plain('x <system-reminder>do it</system-reminder> y <goal id="1">z</goal> <task-notification>n</task-notification>'), 'x do it y z n');
	assert.equal(plain('<harness-note>a</harness-note> «b» <Promise<void>>'), 'a b <Promise<void>>');
	assert.match(neededNote(false, 'type Pair<A, B> = [A, B]', [], { sign: 'long', n: 40 }), /«type Pair<A, B> = \[A, B\]»/);
});

test('reloading the subagent extension leaves one own SIGINT and exit hook and Ctrl+C still ends the process', async () => {
	const realExit = process.exit;
	const before = { sigint: process.listeners('SIGINT'), exit: process.listeners('exit') };
	const own = (event) => process.listeners(event).filter((listener) => !before[event === 'SIGINT' ? 'sigint' : 'exit'].includes(listener));
	let exited;
	const exit = new Promise((resolve) => { process.exit = (code) => resolve(code); });
	let foreign;
	// the runner may hold SIGINT listeners of its own: they are foreign to the extension, so set them aside
	for (const listener of before.sigint) process.off('SIGINT', listener);
	try {
		installLeavingHooks();
		const second = await import(`${pathToFileURL(path.join(root, 'agent/extensions/pi-subagents/src/extension/index.ts')).href}?reload`);
		second.installLeavingHooks();
		installLeavingHooks();
		assert.equal(own('SIGINT').length, 1, 'one SIGINT handler after reloads');
		assert.equal(own('exit').length, 1, 'one exit hook after reloads');
		own('SIGINT')[0]();
		exited = await exit;
		assert.equal(exited, 130);

		// a listener that is not ours still owns the decision
		let again = false;
		process.exit = () => { again = true; };
		foreign = () => {};
		process.on('SIGINT', foreign);
		own('SIGINT').find((listener) => listener !== foreign)();
		await new Promise((resolve) => setTimeout(resolve, 100));
		assert.equal(again, false, 'a foreign SIGINT listener suppresses the exit');
	} finally {
		process.exit = realExit;
		for (const listener of before.sigint) process.on('SIGINT', listener);
		if (foreign) process.off('SIGINT', foreign);
		for (const listener of own('SIGINT')) process.off('SIGINT', listener);
		for (const listener of own('exit')) process.off('exit', listener);
	}
});
