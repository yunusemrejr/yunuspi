import test from 'node:test';
import assert from 'node:assert/strict';
import { describeFailure, failureKind, isRetryableAssistantError, maySwitchWhenExhausted, needsOtherRoute, retryAssistantCall } from '../core/ai/src/utils/retry.js';
import { isContextOverflow } from '../core/ai/src/utils/overflow.js';

const failed = errorMessage => ({ role: 'assistant', stopReason: 'error', errorMessage, content: [] });

test('gateway and socket wordings that a retry saves are retried', () => {
  for (const message of [
    'upstream_error: upstream SSE stream failed', 'upstream_stream_read_error', 'Upstream HTTP/2 stream failed',
    'Unable to forward upstream stream', 'The upstream provider returned an error', 'Connection closed.',
    'read ECONNRESET', 'write EPIPE', 'connect ETIMEDOUT', 'The service is temporarily unavailable',
    'server_busy', 'The servers are currently busy', 'Selected model is at capacity', 'slow_down',
    'Request rate increased too quickly', 'stream disconnected before completion', '525 SSL handshake failed',
    'The provider ended the response before it was complete.', 'websocket_connection_limit_reached',
  ]) assert.equal(isRetryableAssistantError(failed(message)), true, message);
});

test('account limits and rejected requests are still not retried', () => {
  for (const message of ['insufficient_quota: upstream_error', 'quota exceeded, service temporarily unavailable', 'Invalid API key', 'model not found'])
    assert.equal(isRetryableAssistantError(failed(message)), false, message);
});

test('only a real size overflow asks for compaction', () => {
  assert.equal(isContextOverflow(failed('413 {"error":{"type":"request_too_large"}}')), true);
  assert.equal(isContextOverflow(failed('400 decoded body exceeds 50331648 bytes')), true);
  assert.equal(isContextOverflow(failed('plugin_request_too_large: the plugin payload was refused')), false);
});

const answered = (status, errorMessage) => ({ ...failed(errorMessage), provider: 'cerebras', model: 'qwen-3.8-27b', providerRetry: { status } });

test('a failure that waiting does not fix is named in plain words and sends the run to another route', () => {
  for (const [status, message, kind, plain] of [
    [402, '402 status code (no body)', 'payment', 'Cerebras refused: payment required (402)'],
    [401, '401 invalid api key', 'credentials', 'Cerebras rejected the key or sign-in (401)'],
    [404, '404 No endpoints found for qwen', 'model-unavailable', 'Cerebras has no route for qwen-3.8-27b (404)'],
  ]) {
    const reply = answered(status, message);
    assert.equal(failureKind(reply), kind, message);
    assert.equal(needsOtherRoute(kind), true);
    assert.equal(describeFailure(reply), plain);
    assert.equal(isRetryableAssistantError(reply), false, message);
  }
  assert.equal(failureKind(answered(429, '429 Provider returned error: rate-limited upstream, retry shortly')), 'rate-limit');
  // The status is not overruled by words the body quotes; overflow is for compaction.
  for (const [status, body, kind] of [
    [400, 'permission denied: unknown model', 'other'], [400, 'The model foo does not exist', 'other'], [422, 'model not found', 'other'],
    [400, 'Your credit balance is too low', 'payment'], [429, 'insufficient_quota', 'payment'],
    [500, 'unauthorized upstream', 'server'], [429, 'forbidden', 'rate-limit'], [413, 'request_too_large', 'other'],
  ]) assert.equal(failureKind(answered(status, body)), kind, `${status} ${body}`);
  assert.equal(failureKind(failed('Unauthorized')), 'credentials');
  assert.equal(maySwitchWhenExhausted('rate-limit'), true);
  assert.equal(maySwitchWhenExhausted('connection'), false);
  assert.equal(failureKind({ ...failed('terminated'), providerRetry: { responseBodyInterrupted: true } }), 'connection');
});

test('the wait between tries of a rate limit follows the configured cooldown', async () => {
  const waits = [];
  const real = globalThis.setTimeout;
  globalThis.setTimeout = (done, ms) => (waits.push(ms), real(done, 0));
  try {
    let calls = 0;
    await retryAssistantCall(async () => (calls++ ? { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'ok' }] } : answered(429, '429 slow down')),
      { enabled: true, maxRetries: 2, baseDelayMs: 5, cooldownDelayMs: 40 }, undefined, {});
  } finally { globalThis.setTimeout = real; }
  assert.deepEqual(waits, [40]);
});
