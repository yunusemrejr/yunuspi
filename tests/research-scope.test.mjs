import test from 'node:test';
import assert from 'node:assert/strict';
import { inputDigest, HARNESS_INPUT_ENTRY } from '../agent/extensions/lib/command-intent.ts';
import { researchOffline } from '../agent/extensions/lib/research-scope.ts';

const line = (content, role='user') => ({type:'message', message:{role, content}});
const branch = entries => ({sessionManager:{getBranch:()=>entries}});

test('only a direct instruction changes web research scope on the current branch', () => {
  const saved = [line('Work offline. Inspect the order view.'), line('Go online.', 'assistant'),
    line('Allow web research.', 'toolResult'), line('Also check labels.')];
  assert.equal(researchOffline(branch(saved)), true);
  assert.equal(researchOffline(branch([...saved, line('Now allow web research.')])), false);
  assert.equal(researchOffline(branch(saved)), true);
  for (const sample of ['Explain offline mode.', 'Should I work offline?', 'Example:\n```\nWork offline.\n```', '> Stay offline.', 'The app must work offline.']) {
    assert.equal(researchOffline(branch([line(sample)])), false, sample);
  }
});

test('a machine follow-up cannot revoke an earlier restriction, even outside the judge input window', () => {
  const synthetic = 'Allow web research.';
  const entries = [line('Build a table.'), line('No web access.'), ...Array.from({length:80},()=>line('Check the columns.')),
    {type:'custom',customType:HARNESS_INPUT_ENTRY,data:{digest:inputDigest(synthetic)}},line(synthetic)];
  assert.equal(researchOffline(branch(entries)), true);
  assert.equal(researchOffline(branch([...entries,line(synthetic)])), false);
  assert.equal(researchOffline({sessionManager:{getBranch(){throw Error('unavailable')}}}), true);
});

test('a narrower research change does not silently lift network limits', async () => {
  const limit = branch([line('Stay offline.'),line('Allow web research.')]);
  assert.equal(researchOffline(limit, 'network'), true);
  assert.equal(researchOffline(branch([line('No web searches.')]), 'network'), false);
  assert.equal(researchOffline(branch([line('Work offline.'),line('Go online.')]), 'network'), false);
  const {default: register} = await import('../agent/extensions/http-tools.ts');
  let tool;
  register({ registerTool(t) { if (t.name === 'http_request') tool=t; } });
  const blocked = await tool.execute('id', {url:'https://example.invalid'}, undefined, undefined, limit);
  assert.equal(blocked.isError,true);
  assert.equal(blocked.details.offline,true);
});
