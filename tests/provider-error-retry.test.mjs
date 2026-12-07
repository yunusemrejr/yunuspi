import test from 'node:test';
import assert from 'node:assert/strict';
import { isRetryableAssistantError } from '../core/ai/src/utils/retry.js';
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
