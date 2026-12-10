import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import register from '../agent/extensions/cost-governor.ts';

function fixture(t) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-governor-budget-'));
	const keys = ['PI_CODING_AGENT_DIR', 'PI_TOOL_RESULT_MAX', 'PI_TURN_TOOL_RESULT_MAX', 'PI_CONTEXT_GOVERNOR', 'PI_COST_BUDGET_USD'];
	const saved = Object.fromEntries(keys.map(key => [key, process.env[key]]));
	Object.assign(process.env, { PI_CODING_AGENT_DIR: dir, PI_TOOL_RESULT_MAX: '10000', PI_TURN_TOOL_RESULT_MAX: '12000', PI_CONTEXT_GOVERNOR: 'on', PI_COST_BUDGET_USD: 'off' });
	t.after(() => { for (const key of keys) saved[key] === undefined ? delete process.env[key] : process.env[key] = saved[key]; fs.rmSync(dir, { recursive: true, force: true }); });
	const hooks = new Map();
	register({ on: (name, fn) => hooks.set(name, fn), registerTool() {}, registerCommand() {}, appendEntry() {} });
	const ctx = { sessionManager: { getSessionId: () => 'fixture', getBranch: () => [] } };
	return { hooks, ctx };
}

test('unknown tools spill full output and retain metadata', async t => {
	const { hooks, ctx } = fixture(t);
	const text = `HEAD${'x'.repeat(60000)}TAIL`;
	const details = { optimisticConcurrency: { version: 3 }, custom: 'kept' };
	const result = await hooks.get('tool_result')({ toolName: 'subagent', content: [{ type: 'text', text }], details }, ctx);
	assert.ok(result.content[0].text.length <= 10000);
	assert.match(result.content[0].text, /^HEAD/);
	assert.match(result.content[0].text, /TAIL$/);
	assert.deepEqual(result.details.optimisticConcurrency, details.optimisticConcurrency);
	assert.equal(result.details.custom, 'kept');
	assert.equal(fs.readFileSync(result.details.fullOutputPath, 'utf8'), text);
});

test('unchanged and parallel results consume a turn budget, which resets', async t => {
	const { hooks, ctx } = fixture(t);
	const invoke = text => hooks.get('tool_result')({ toolName: 'bg_output', content: [{ type: 'text', text }] }, ctx);
	assert.equal(await invoke('a'.repeat(9000)), undefined);
	const text = 'b'.repeat(60000);
	const results = await Promise.all([invoke(text), invoke(text)]);
	assert.ok(results[0].content[0].text.length <= 3000);
	assert.ok(results[1].content[0].text.length <= 2000);
	for (const result of results) assert.equal(fs.readFileSync(result.details.fullOutputPath, 'utf8'), text);
	hooks.get('turn_start')({}, ctx);
	const reset = await invoke(text);
	assert.equal(reset.content[0].text.length, 10000);
});

test('line-capped reads retain their details', async t => {
	const { hooks, ctx } = fixture(t);
	const details = { diff: 'retained' };
	const result = await hooks.get('tool_result')({ toolName: 'read', content: [{ type: 'text', text: 'line\n'.repeat(4000) }], details }, ctx);
	assert.deepEqual(result.details, details);
});

test('exhausted turn caps results when spill storage fails and preserves upstream paths', async t => {
	const { hooks, ctx } = fixture(t);
	const invoke = (text, details) => hooks.get('tool_result')({ toolName: 'mcp_search', content: [{ type: 'text', text }], details }, ctx);
	const obstruction = path.join(process.env.PI_CODING_AGENT_DIR, 'not-a-directory');
	fs.writeFileSync(obstruction, 'fixture');
	process.env.PI_CODING_AGENT_DIR = obstruction;
	for (const upstream of [undefined, '/existing/full-output.txt']) {
		hooks.get('turn_start')({}, ctx);
		assert.equal(await invoke('a'.repeat(10000)), undefined);
		assert.equal(await invoke('b'.repeat(2000)), undefined);
		const result = await invoke(`HEAD${'x'.repeat(60000)}TAIL`, { custom: 'kept', ...(upstream ? { fullOutputPath: upstream } : {}) });
		assert.ok(result.content[0].text.length <= 2000);
		assert.match(result.content[0].text, /^HEAD/);
		assert.match(result.content[0].text, /TAIL$/);
		assert.equal(result.details.custom, 'kept');
		if (upstream) {
			assert.equal(result.details.fullOutputPath, upstream);
			assert.ok(result.content[0].text.includes(upstream));
		} else {
			assert.equal(result.details.fullOutputPath, undefined);
			assert.match(result.content[0].text, /could not be spilled/i);
		}
	}
});

test('budgets reset at run and session boundaries', async t => {
	const { hooks, ctx } = fixture(t);
	const invoke = text => hooks.get('tool_result')({ toolName: 'mcp_search', content: [{ type: 'text', text }] }, ctx);
	await invoke('x'.repeat(60000));
	for (const boundary of ['agent_start', 'session_start', 'session_switch']) {
		hooks.get(boundary)({}, ctx);
		const result = await invoke('x'.repeat(60000));
		assert.equal(result.content[0].text.length, 10000, boundary);
	}
});
