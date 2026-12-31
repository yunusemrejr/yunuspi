import test from 'node:test';
import assert from 'node:assert/strict';
import { activityLines, costRouteLines, costText, formatCostAmount } from '../desktop/renderer/usage.mjs';
import { collectSessionStats } from '../core/coding-agent/src/core/session-accounting.js';

test('route subtotals include model switches and delegated and helper calls', () => {
  const message = (id, provider, model, cost) => ({ type: 'message', id, message: { role: 'assistant', provider, model, usage: { cost: { total: cost, source: 'provider-reported' } } } });
  const entries = [
    message('a', 'openai', 'first', 0.2), message('b', 'anthropic', 'second', 0.3), message('c', 'openai', 'first', 0.1),
    { type: 'custom', customType: 'auxiliary-model-usage-v1', data: { id: 'helper', owner: 'fixture', provider: 'deepseek', model: 'flash', status: 'completed', usage: { cost: { total: 0.05, source: 'provider-reported' } } } },
    { type: 'custom', customType: 'subagent-cost-v1', data: { runId: 'worker', results: [{ index: 0, runId: 'worker', model: 'anthropic/child', usage: { cost: 0.4, costDetails: { reported: 0.4, estimated: 0, unknown: false, subscription: false, seen: true } } }] } },
  ];
  const stats = collectSessionStats(entries);
  assert.ok(Math.abs(stats.cost - 1.05) < 1e-9);
  const routes = Object.fromEntries(stats.costRoutes.map(({route, cost}) => [route, cost]));
  assert.ok(Math.abs(routes['openai/first'] - 0.3) < 1e-9);
  assert.equal(routes['anthropic/second'], 0.3);
  assert.equal(routes['anthropic/child'], 0.4);
  assert.equal(routes['deepseek/flash'], 0.05);
  assert.ok(costRouteLines(stats).includes('anthropic/child: $0.400000'));
});

test('route display handles tiny amounts and ignores invalid rows', () => {
  assert.deepEqual(costRouteLines({costRoutes: [{route:'p/m', cost:0.0000001}, {route:'p/n', cost:0}, {route:'bad', cost:NaN}, null]}), ['p/m: $1.000e-7']);
  assert.deepEqual(costRouteLines({}), []);
});

test('small category costs stay visible and incomplete totals are unknown', () => {
  assert.equal(formatCostAmount(0.0004), '$0.000400');
  assert.equal(formatCostAmount(0.0000001), '$1.000e-7');
  assert.equal(costText({ costLabel: '$0.000800', cost: 0.0008, accountingIncomplete: true }), 'cost unknown');
  assert.equal(costText({ costLabel: '$0.000800+?', cost: 0.0008 }), '$0.0008 + unknown total');
});

test('retained activity counts named calls, repeated invocations and decision receipts separately', () => {
  const call = (id, name) => ({type:'toolCall',id,name});
  const message = (id, content) => ({type:'message',id,message:{role:'assistant',content}});
  const receipt = status => ({type:'custom',customType:'auxiliary-model-usage-v1',data:{id:'decision-1',owner:'jev',provider:'openrouter',model:'fixture/model',status}});
  const entries = [
    message('a',[call('1','read'),call('2','read'),call('3','mcp'),call('4','server_search')]),
    message('a',[call('2','read')]),
    message('different',[call('2','read')]),
    {type:'custom',customType:'jev-usage-v1',data:{cached:false,billingReceiptId:'decision-1'}},
    {type:'custom',customType:'jev-usage-v1',data:{cached:true}},
    {type:'custom',customType:'jev-usage-v1',id:'failed',data:{outcome:'timeout',cached:false}},
    {type:'custom',customType:'jev-usage-v1',id:'failed',data:{outcome:'timeout',cached:false}},
    receipt('pending'), receipt('completed'),
  ];
  const stats = collectSessionStats(entries);
  assert.equal(stats.toolCalls,5);
  assert.deepEqual(stats.activity.tools,[{name:'read',calls:3},{name:'mcp',calls:1},{name:'server_search',calls:1}]);
  assert.equal(stats.activity.decisionResponses,2);
  assert.equal(stats.activity.cachedDecisionResponses,1);
  assert.equal(stats.activity.decisionRequests,2);
  assert.equal(stats.activity.auxiliaryRequests,1);
  assert.deepEqual(activityLines(stats),['Recorded auxiliary provider requests: 1','Recorded decision responses: 2 (1 cached)','Recorded decision attempts: 2']);
  assert.match(stats.costLabel,/\?/,'missing usage remains unknown');
  assert.deepEqual(activityLines(collectSessionStats([])),[],'missing telemetry is not claimed as zero');
});

test('failed linked decisions are counted once as attempts and never as responses', () => {
  const stats = collectSessionStats([
    {type:'custom',customType:'jev-usage-v1',data:{outcome:'failed',cached:false,billingReceiptId:'failure-1'}},
    {type:'custom',customType:'auxiliary-model-usage-v1',data:{id:'failure-1',owner:'jev',provider:'openrouter',model:'fixture/model',status:'failed'}},
  ]);
  assert.equal(stats.activity.decisionRequests,1);
  assert.equal(stats.activity.decisionResponses,undefined);
  assert.match(stats.costLabel,/\?/);
});
