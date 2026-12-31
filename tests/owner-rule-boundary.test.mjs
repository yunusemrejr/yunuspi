import test from 'node:test';
import assert from 'node:assert/strict';
import { OWNER_RULE } from '../core/coding-agent/src/core/owner-rule.js';
import { buildSystemPrompt, ensureOwnerRule } from '../core/coding-agent/src/core/system-prompt.js';
import { AgentSession } from '../core/coding-agent/src/core/agent-session.js';

const open = '<yunuspi-owner-rule>', close = '</yunuspi-owner-rule>';
const assertOne = prompt => {
  assert.equal(prompt.split(open).length - 1, 1);
  assert.equal(prompt.split(close).length - 1, 1);
  assert.equal(prompt.split(OWNER_RULE).length - 1, 1);
};

test('the final prompt restores missing, stale, duplicate and malformed marked rules', () => {
  for (const original of [
    'custom', `before ${open}stale${close} after`,
    `before ${OWNER_RULE} middle ${OWNER_RULE} after`,
    `before ${open}orphan text`, `before ${close} orphan text`, `before ${open}keep this ${OWNER_RULE} after`,
  ]) {
    const result = ensureOwnerRule(original);
    assertOne(result);
    assert.match(result, /before|custom/);
    if (original.includes('keep this')) assert.match(result, /keep this/);
    assert.equal(ensureOwnerRule(result), result, 'normalization is stable across requests');
  }
});

test('custom, notes-disabled and child prompts carry one owner rule', () => {
  const previous = { notes: process.env.PI_WORKING_NOTES, child: process.env.PI_SUBAGENT_CHILD };
  try {
    for (const child of ['0', '1']) {
      process.env.PI_WORKING_NOTES = '0'; process.env.PI_SUBAGENT_CHILD = child;
      for (const customPrompt of [undefined, `custom ${OWNER_RULE}`]) {
        const prompt = buildSystemPrompt({ cwd: '/fixture', customPrompt, selectedTools: [], contextFiles: [], skills: [] });
        assertOne(prompt);
      }
    }
  } finally {
    for (const [key, value] of [['PI_WORKING_NOTES', previous.notes], ['PI_SUBAGENT_CHILD', previous.child]])
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
});

test('carried and replaced extension prompts are normalized at the session boundary', () => {
  const effective = AgentSession.prototype._effectiveSystemPrompt;
  for (const state of [
    { _systemPromptOverride: 'replacement', _baseSystemPrompt: 'base' },
    { _baseSystemPrompt: 'base', _carriedSystemPrompt: { base: 'base', prompt: `base ${open}stale${close}` } },
    { _baseSystemPrompt: `new ${OWNER_RULE}`, _carriedSystemPrompt: { base: 'base', prompt: `base ${OWNER_RULE}` } },
  ]) assertOne(effective.call(state));
});
