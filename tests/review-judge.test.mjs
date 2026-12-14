// The judge of a completion review: team.judge picks its route (Astra by default), the ways it can be unavailable, and what a verdict says about who judged it.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createJiti } from 'jiti';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yunuspi-review-judge-'));
process.env.PI_CODING_AGENT_DIR = root;
delete process.env.PI_OFFLINE;
after(() => fs.rmSync(root, { recursive: true, force: true }));

const jiti = createJiti(import.meta.dirname);
const { resolveJudge, judgeLine } = await jiti.import('../agent/extensions/lib/review-judge.ts');
const { DEFAULT_TEAM_CONFIG, parseTeamPatch } = await jiti.import('../agent/extensions/lib/team.ts');

const model = (provider, id) => ({ provider, id, api: 'x', input: ['text'] });
const codex = (id) => model('openai-codex', id);
const settings = (team) => fs.writeFileSync(path.join(root, 'settings.json'), JSON.stringify(team === undefined ? {} : { team }));
/** A context whose registry lists `available`; a refresh swaps in `refreshed`. */
function context({ available = [codex('gpt-6-sol'), codex('gpt-6.2-astra')], refreshed, refresh } = {}) {
  const calls = [];
  let list = available;
  const modelRegistry = { getAvailable: () => list, refresh: refresh ?? (async (options) => { calls.push(options); if (refreshed) list = refreshed; return { errors: new Map() }; }) };
  return { calls, ctx: { cwd: root, modelRegistry, sessionManager: { getSessionId: () => 'judge-session' } } };
}

test('Astra is the default judge, and team.judge takes a model or inherit', () => {
  assert.equal(DEFAULT_TEAM_CONFIG.team.judge, 'openai-codex/latest-astra');
  assert.equal(parseTeamPatch({ team: { judge: 'inherit' } }, 's.json').team.judge, 'inherit');
  assert.equal(parseTeamPatch({ team: { judge: 'example/judge-1' } }, 's.json').team.judge, 'example/judge-1');
  assert.throws(() => parseTeamPatch({ team: { judge: 'off' } }, 's.json'), /team\.judge/, 'a judge is a model or inherit; there is no off');
});

test('the default judge is the newest Astra of the loaded catalog, chosen in the same tick; the catalog refreshes for the next review; a configured model replaces it; inherit keeps the usual route', async () => {
  settings();
  const { ctx, calls } = context({ refreshed: [codex('gpt-6-sol'), codex('gpt-6.2-astra'), codex('gpt-6.3-astra')] });
  assert.deepEqual(resolveJudge(ctx), { setting: 'openai-codex/latest-astra', route: 'openai-codex/gpt-6.2-astra' }, 'synchronous: no await before the review launches');
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls.map((options) => options.providers), [['openai-codex']], 'the provider catalog is refreshed in the background');
  assert.deepEqual(resolveJudge(ctx).route, 'openai-codex/gpt-6.3-astra', 'the next review sees the refreshed catalog');
  await new Promise((resolve) => setImmediate(resolve));
  settings({ judge: 'example/judge-1' });
  const other = context({ available: [model('example', 'judge-1'), codex('gpt-6.3-astra')] });
  assert.deepEqual(await resolveJudge(other.ctx), { setting: 'example/judge-1', route: 'example/judge-1' });
  assert.equal(other.calls.length, 0, 'an exact model needs no catalog refresh');
  settings({ judge: 'inherit' });
  assert.deepEqual(await resolveJudge(other.ctx), { inherit: true });
});

test('every way the judge can be unavailable is named, and none throws', async () => {
  const why = async (ctx) => (await resolveJudge(ctx)).unavailable;
  settings();
  assert.match(await why({ cwd: root }), /no model registry/);
  assert.match(await why(context({ available: [model('deepseek', 'flash')] }).ctx), /no openai-codex login/);
  assert.match(await why(context({ available: [codex('gpt-6-sol')] }).ctx), /not among the available models/);
  assert.equal(await why(context({ refresh: async () => { throw new Error('socket closed'); } }).ctx), undefined, 'a failed background refresh does not stop the loaded catalog');
  assert.match(await why({ cwd: root, modelRegistry: { getAvailable() { throw new Error('registry broke'); } } }), /registry broke/);
  process.env.PI_OFFLINE = '1';
  try { const offline = context(); assert.equal(await why(offline.ctx), undefined); assert.equal(offline.calls.length, 0, 'offline: no refresh'); } finally { delete process.env.PI_OFFLINE; }
  settings({ judge: 'openrouter/openai/gpt-6-astra' });
  assert.match(await why(context({ available: [model('openrouter', 'openai/gpt-6-astra')] }).ctx), /not a subscription login/, 'a paid GPT route stays blocked');
  settings({ judge: 'example/missing' });
  assert.match(await why(context().ctx), /example\/missing.*not among the available models/);
  fs.writeFileSync(path.join(root, 'settings.json'), '{ "team": { "judge": 5 } }');
  assert.match(await why(context().ctx), /team\.judge/, 'unreadable team settings are reported, not thrown');
});

test('a spent weekly ChatGPT quota, or one this session moved past team.subscriptionPoints, makes a Codex judge unavailable', async () => {
  const file = path.join(root, 'codex-usage.json'), now = Date.now(), reset = now + 86_400_000;
  const write = (last, sessions = {}) => fs.writeFileSync(file, JSON.stringify({ last: { weeklyResetAt: reset, at: now, limitReached: false, ...last }, lastAttemptAt: now, sessions }));
  const { ctx } = context({ available: [codex('gpt-6.3-astra')] });
  settings();
  write({ weeklyPercent: 40 });
  assert.equal((await resolveJudge(ctx)).route, 'openai-codex/gpt-6.3-astra', 'quota left');
  write({ weeklyPercent: 100, limitReached: true });
  assert.match((await resolveJudge(ctx)).unavailable, /quota is spent/);
  write({ weeklyPercent: 60 }, { 'judge-session': { baseline: 50, at: now, resetAt: reset } });
  assert.match((await resolveJudge(ctx)).unavailable, /moved too far/, 'ten points past the baseline is over the default of eight');
  settings({ subscriptionPoints: 0 });
  assert.equal((await resolveJudge(ctx)).route, 'openai-codex/gpt-6.3-astra', 'subscriptionPoints 0 switches the points check off');
  settings({ judge: 'example/judge-1' });
  write({ weeklyPercent: 100, limitReached: true });
  assert.equal((await resolveJudge(context({ available: [model('example', 'judge-1')] }).ctx)).route, 'example/judge-1', 'the ChatGPT quota does not stop another provider');
});

test('the verdict line says who judged it, and why not the configured judge when it did not', () => {
  const judge = { setting: 'openai-codex/latest-astra', route: 'openai-codex/gpt-6.3-astra' };
  assert.equal(judgeLine(judge, judge.route), 'Judged by openai-codex/gpt-6.3-astra, the configured judge (openai-codex/latest-astra).');
  assert.equal(judgeLine({ inherit: true }, 'parent/session'), 'Judged by parent/session (team.judge is inherit).');
  assert.equal(judgeLine({ setting: 'openai-codex/latest-astra', unavailable: 'no openai-codex login' }, 'parent/session'), 'Not judged by the configured judge openai-codex/latest-astra: no openai-codex login. Judged by parent/session.');
  assert.match(judgeLine({ setting: 'a/b', unavailable: 'the quota is spent.' }, undefined), /: the quota is spent\. Judged by the reviewer's usual model\.$/);
  const attempts = [{ model: judge.route, routeFailure: 'provider refused the credentials\nfor this model' }, { model: 'parent/session' }];
  assert.equal(judgeLine(judge, 'parent/session', attempts), 'Not judged by the configured judge openai-codex/latest-astra: provider refused the credentials for this model. Judged by parent/session.');
  assert.match(judgeLine(judge, 'parent/session', []), /: the openai-codex\/gpt-6\.3-astra route did not run\./);
  assert.ok(judgeLine({ setting: 'a/b', unavailable: 'x'.repeat(2000) }, 'a/b').length < 320, 'a long reason stays one short line');
});
