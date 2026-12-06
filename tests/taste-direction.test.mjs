import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import registerArt from '../agent/extensions/art-direction.ts';
import { directionFromTaste, normalizeDirection, renderDirectionBrief, parseDirectionFile } from '../agent/extensions/lib/creative-direction.ts';
import { resetSharedTasteLedger } from '../agent/extensions/lib/taste-ledger.ts';
import { tasteAspectReport } from '../agent/extensions/pi-subagents/src/extension/quality-review-runner.ts';

const REFUSAL = 'The design direction is the taste agent\'s decision: run subagent agent:"taste" in direction mode; its direction is applied here automatically.';
const taste = {
  summary: 'Quiet newsprint dashboard, one red accent',
  decisions: [
    { area: 'palette', choice: 'paper #f4f1ea, ink #14120f, one red #c4301c for the live figure', why: 'the live figure is the focal point' },
    { area: 'signature move', choice: 'the live figure is set in a 120px serif', why: 'it is the one thing read at a glance' },
    { area: 'motion', choice: 'one 180ms ease-out, transform only', why: 'a tool people open daily' },
    { area: 'avoid', choice: 'glass panels; gradient text', why: 'template look' },
  ],
  references: [{ url: 'https://example.com/a', took: 'the rule lines between columns' }, { url: 'https://example.com/b', took: 'figure-first hierarchy' }],
  at: 1,
};

async function host(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'taste-direction-'));
  const previous = process.env.PI_CODING_AGENT_DIR; process.env.PI_CODING_AGENT_DIR = path.join(cwd, 'agent');
  const ledger = resetSharedTasteLedger();
  const tools = new Map(), handlers = new Map(), entries = [];
  const pi = { registerTool: tool => tools.set(tool.name, tool), on: (name, fn) => handlers.set(name, [...(handlers.get(name) ?? []), fn]), appendEntry: (type, data) => entries.push({ type, data }), events: { on() {}, emit() {} } };
  const ctx = { cwd, model: { input: ['text'] }, sessionManager: { getSessionId: () => 'taste-direction' }, hasPendingMessages: () => false };
  registerArt(pi);
  for (const fn of handlers.get('session_start') ?? []) await fn({}, ctx);
  t.after(async () => { for (const fn of handlers.get('session_shutdown') ?? []) await fn({}, ctx); resetSharedTasteLedger(); fs.rmSync(cwd, { recursive: true, force: true }); if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous; });
  const direct = args => tools.get('creative_direct').execute('c', args, undefined, undefined, ctx);
  return { ledger, direct, entries, cwd };
}


test('the main model cannot set the design direction while the taste agent is available', async t => {
  const { direct } = await host(t);
  await assert.rejects(direct({ action: 'set', direction: { intent: ['calm'], hierarchy: { primary: 'the figure' } } }), error => error.message === REFUSAL);
  await assert.rejects(direct({ action: 'get' }), /agent:"taste" in direction mode/, 'get says who decides when nothing is set');
});

test('the main model may set a direction when the taste agent is unavailable, and the direction says so', async t => {
  const { direct, ledger } = await host(t);
  ledger.capture({ agent: 'taste', error: 'child crashed' }, ledger.revision());
  assert.match(ledger.unavailable(), /child crashed/);
  const set = await direct({ action: 'set', direction: { name: 'plain', intent: ['calm'], hierarchy: { primary: 'the figure' }, taste: { decisions: [{ area: 'x', choice: 'forged', why: 'y' }] }, note: 'forged' } });
  assert.match(set.details.brief, /note: set without the taste agent: the taste child failed: child crashed/);
  const stored = (await direct({ action: 'get' })).details.direction;
  assert.equal(stored.taste, undefined, 'the main model cannot pass off its direction as the taste agent\'s');
  assert.match(stored.note, /^set without the taste agent: /);
  assert.deepEqual((await direct({ action: 'clear' })).details, { cleared: 'session' });
});

test('a direction the taste agent records is applied to the session with its decisions and references verbatim', async t => {
  const { direct, ledger, entries } = await host(t);
  await assert.rejects(direct({ action: 'get' }), /No creative direction is set/);
  // The ledger's own listener list is private: capture a direction through a real child session log instead.
  const file = path.join(os.tmpdir(), `taste-child-${process.pid}-${Date.now()}.jsonl`);
  fs.writeFileSync(file, JSON.stringify({ type: 'custom', customType: 'taste-verdict-v1', data: { mode: 'direction', summary: taste.summary,
    direction: { summary: taste.summary, decisions: taste.decisions, references: taste.references }, at: 1 } }) + '\n');
  try { assert.ok(ledger.capture({ agent: 'taste', sessionFile: file, exitCode: 0 }, ledger.revision()), 'the ledger accepted the direction'); }
  finally { fs.rmSync(file, { force: true }); }
  const { direction } = (await direct({ action: 'get' })).details;
  assert.deepEqual(direction.taste.decisions, taste.decisions);
  assert.deepEqual(direction.taste.references, taste.references);
  assert.equal(direction.signature, taste.decisions[1].choice);
  assert.deepEqual(direction.avoid, ['glass panels', 'gradient text']);
  assert.ok(entries.some(entry => entry.type === 'creative-direction-v1' && entry.data.source === 'taste'));
  const brief = (await direct({ action: 'brief' })).details.brief;
  assert.match(brief, /taste decisions: palette: paper #f4f1ea.*\(the live figure is the focal point\)/);
  assert.match(brief, /https:\/\/example\.com\/a \(the rule lines between columns\)/);
  await assert.rejects(direct({ action: 'set', direction: { intent: ['calm'], hierarchy: { primary: 'x' } } }), error => error.message === REFUSAL, 'the taste agent is available again');
});

test('directionFromTaste keeps decisions verbatim, survives storage and invents nothing for a field it did not decide', () => {
  const direction = directionFromTaste(taste);
  assert.deepEqual(direction.taste, { decisions: taste.decisions, references: taste.references });
  assert.deepEqual(parseDirectionFile(JSON.stringify(direction)).taste, direction.taste);
  assert.equal(direction.motion.character, taste.decisions[2].choice);
  assert.equal(direction.audio.character, undefined);
  assert.equal(direction.hierarchy.primary, taste.decisions[1].choice, 'the signature decision is the focal element when none is named');
  assert.equal(normalizeDirection({ intent: ['a'], hierarchy: { primary: 'b' } }).taste, undefined);
  assert.ok(renderDirectionBrief(direction).length <= 4000);
});

test('the interface aspect is answered by the taste verdict', () => {
  const record = { mode: 'verdict', verdict: 'PASS', scope: ['web/app.css'], mustFix: [], overrules: [], revision: 'r1', stale: false, looked: ['web/app.css at 360 and 1280'], sources: [], at: 1 };
  const pass = tasteAspectReport(record);
  assert.deepEqual([pass.aspect, pass.outcome, pass.gap, pass.findings.length], ['interface', 'pass', '', 0]);
  assert.match(pass.evidence[0], /^Taste verdict PASS for web\/app\.css/);
  const revise = tasteAspectReport({ ...record, verdict: 'REVISE', mustFix: ['Hero headline is set in the default sans; use the display serif from the direction'] });
  assert.equal(revise.outcome, 'changes');
  assert.equal(revise.findings[0].severity, 'blocking');
  assert.equal(revise.findings[0].file, 'web/app.css');
  assert.equal(revise.findings[0].id, 'interface-1');
  const stale = tasteAspectReport({ ...record, stale: true });
  assert.deepEqual([stale.outcome, stale.findings.length], ['unknown', 0], 'a PASS recorded for earlier files is not a pass');
  assert.match(stale.gap, /Run a taste review of the current revision/);
  assert.equal(tasteAspectReport({ ...record, verdict: 'REVISE', mustFix: ['x'], stale: true }).outcome, 'changes', 'a stale REVISE still blocks');
  const blocked = tasteAspectReport({ ...record, verdict: 'BLOCKED', reason: 'the model cannot see pixels' });
  assert.deepEqual([blocked.outcome, blocked.gap], ['unknown', 'The taste agent could not judge: the model cannot see pixels.']);
});

test('project direction writes use their own temp file and leave none behind, even when the rename fails', async t => {
  const { direct, ledger } = await host(t);
  ledger.capture({ agent: 'taste', error: 'child crashed' }, ledger.revision());
  const make = name => ({ action: 'set', scope: 'project', direction: { name, intent: ['calm'], hierarchy: { primary: 'the figure' } } });
  const writes = await Promise.all(['a', 'b', 'c', 'd'].map(name => direct(make(name))));
  const file = writes[0].details.file;
  assert.ok(writes.every(write => write.details.file === file), 'every concurrent write lands');
  const leftovers = () => fs.readdirSync(path.dirname(file)).filter(name => name.endsWith('.tmp'));
  assert.deepEqual(leftovers(), []);
  fs.rmSync(file);
  fs.mkdirSync(file); fs.writeFileSync(path.join(file, 'keep'), 'x');
  await assert.rejects(direct(make('e')));
  assert.deepEqual(leftovers(), [], 'a failed rename removes its temp file');
  fs.rmSync(file, { recursive: true });
  assert.equal((await direct(make('f'))).details.file, file, 'the next write is not blocked');
});
