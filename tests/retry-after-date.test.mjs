import test from 'node:test';
import assert from 'node:assert/strict';
import {readRetryAfterMs} from '../core/ai/src/utils/provider-retry.js';

const now = Date.parse('Sun, 06 Nov 1994 08:49:00 GMT');
const wait = value => readRetryAfterMs({'retry-after': value}, now);

test('a retry-after that is not seconds and not an HTTP date gives no wait (V8 reads "1." as a year)', () => {
  for (const value of ['1.', '1e3', 'soon', 'Nov 6', '1994-11-06T08:49:37Z']) assert.equal(wait(value), undefined, value);
});

test('the three HTTP date shapes and plain seconds still give their wait', () => {
  assert.equal(wait('Sun, 06 Nov 1994 08:49:37 GMT'), 37000);
  assert.equal(wait('Sunday, 06-Nov-94 08:49:37 GMT'), 37000);
  assert.equal(wait('Sun Nov  6 08:49:37 1994'), 37000);
  assert.equal(wait('Sun, 06 Nov 1994 08:48:00 GMT'), undefined, 'a date in the past');
  assert.equal(wait('90'), 90000);
  assert.equal(wait('1.5'), 1500);
});
