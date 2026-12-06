import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TEAM_ROLES, teamOptions, validTeamValue } from '../desktop/renderer/team-settings.mjs';
import { createModelChoices } from '../desktop/model-choices.mjs';
import * as prefs from '../core/coding-agent/src/core/model-preferences.js';

test('team roles accept configured providers and offer auto', () => {
  for (const key of ['helper', 'legwork', 'taste', 'sublegwork', 'decision', 'decisionSubagent']) {
    for (const model of ['auto', 'deepseek/chat', 'friendli/model', 'openai-codex/model']) assert.equal(validTeamValue(key, model), true, `${key}: ${model}`);
    const role = TEAM_ROLES.find(item => item.key === key);
    const models = [{ provider: 'deepseek', id: 'chat' }, { provider: 'friendli', id: 'model' }, { provider: 'openai-codex', id: 'model' }];
    const options = teamOptions(role, models, role.fallback);
    for (const value of ['auto', ...models.map(m => `${m.provider}/${m.id}`)]) assert.ok(options.some(option => option.value === value), `${key}: ${value}`);
  }
});

test('model picker includes auto and plans using price and provider', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'desktop-models-'));
  try {
    const models = [{ provider: 'deepseek', id: 'deepseek-chat', cost: { input: 0.1, output: 0.2 } }, { provider: 'friendli', id: 'qwen-chat', cost: { input: 4, output: 4 } }];
    const api = createModelChoices({ prefs, settings: async () => ({ getModelProviders: () => ({}), getOpenrouterUpstreams: () => ({}) }), listModels: async () => models, cacheFile: path.join(dir, 'cache.json'), modelsJsonPath: path.join(dir, 'models.json'), currentModelOf: async () => null, emit: () => {} });
    const result = await api.choices({});
    assert.equal(result.models[0].provider, 'auto'); assert.equal(result.models[0].id, 'auto');
    assert.match(result.models[0].name, /Auto/); assert.equal(result.autoPlan.main.provider, 'deepseek');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('modified desktop scripts parse', () => {
  for (const file of ['desktop/main.mjs', 'desktop/preload.cjs', 'desktop/model-choices.mjs', 'desktop/renderer/app.js', 'desktop/renderer/team-settings.mjs']) execFileSync(process.execPath, ['--check', file]);
});
