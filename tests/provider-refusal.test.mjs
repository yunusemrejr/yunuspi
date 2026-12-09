import test from 'node:test';
import assert from 'node:assert/strict';
import { formatProviderRefusalGuidance, isProviderPolicyRefusal } from '../agent/extensions/lib/provider-refusal.ts';

test('isProviderPolicyRefusal detects genuine provider policy and content-filter rejections', () => {
	assert.equal(isProviderPolicyRefusal({ stopReason: 'refusal' }), true);
	assert.equal(isProviderPolicyRefusal({ stopReason: 'sensitive' }), true);
	assert.equal(isProviderPolicyRefusal({ stopReason: 'content_filter' }), true);
	assert.equal(
		isProviderPolicyRefusal({ stopReason: 'error', errorMessage: 'The model refused to complete the request' }),
		true,
	);
	assert.equal(
		isProviderPolicyRefusal({ stopReason: 'error', errorMessage: 'Provider stopped with: sensitive' }),
		true,
	);
	assert.equal(
		isProviderPolicyRefusal({ stopReason: 'error', errorMessage: 'Request failed: content_policy_violation' }),
		true,
	);
	assert.equal(
		isProviderPolicyRefusal({ stopReason: 'error', errorMessage: 'Blocked due to PROHIBITED_CONTENT' }),
		true,
	);
});

test('isProviderPolicyRefusal ignores transient outages, rate limits, auth errors, and normal answers', () => {
	assert.equal(isProviderPolicyRefusal(null), false);
	assert.equal(isProviderPolicyRefusal({ stopReason: 'stop', text: 'Normal reply' }), false);
	assert.equal(isProviderPolicyRefusal({ stopReason: 'length', errorMessage: '' }), false);
	assert.equal(isProviderPolicyRefusal({ stopReason: 'error', errorMessage: 'HTTP 429 rate limit exceeded' }), false);
	assert.equal(isProviderPolicyRefusal({ stopReason: 'error', errorMessage: 'HTTP 503 service unavailable' }), false);
	assert.equal(isProviderPolicyRefusal({ stopReason: 'error', errorMessage: 'Request timed out after 30s' }), false);
	assert.equal(isProviderPolicyRefusal({ stopReason: 'error', errorMessage: '401 invalid_api_key' }), false);
	assert.equal(isProviderPolicyRefusal({ stopReason: 'error', errorMessage: 'insufficient_quota on billing account' }), false);
	assert.equal(isProviderPolicyRefusal({ stopReason: 'error', errorMessage: 'maximum context length exceeded' }), false);
});

test('formatProviderRefusalGuidance instructs handoff or rephrasing without silent dilution', () => {
	const msg = formatProviderRefusalGuidance('anthropic');
	assert.match(msg, /Provider "anthropic"/);
	assert.match(msg, /Do not silently alter or weaken/);
	assert.match(msg, /another configured provider\/agent/);
	assert.match(msg, /ask the user to rephrase/);
});
