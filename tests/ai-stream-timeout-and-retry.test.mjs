import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { piWithStreamIdle } from '../core/ai/src/utils/event-stream.js';
import { MAX_RETRY_TIMER_MS, readRetryAfterMs } from '../core/ai/src/utils/provider-retry.js';
import { assistantRetryDelay } from '../core/ai/src/utils/retry.js';

const model = { api: 'openai-completions', provider: 'test', id: 'test' };
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

test('idle wrapper clones options and aborts silent startup at first event deadline', async () => {
    const options = { timeoutMs: 200, firstEventTimeoutMs: 20 };
    let received;
    const stream = piWithStreamIdle(model, options, opts => {
        received = opts;
        return new Promise(() => {});
    });
    const result = await stream.result();
    assert.equal(received._streamIdleManaged, true);
    assert.equal(options._streamIdleManaged, undefined);
    assert.notEqual(received, options);
    assert.equal(received.signal.aborted, true);
    assert.match(result.errorMessage, /20ms without first assistant content/);
});

test('regular events keep a stream alive beyond its idle budget', async () => {
    const final = { stopReason: 'stop' };
    const stream = piWithStreamIdle(model, { timeoutMs: 100, firstEventTimeoutMs: 100 }, () => ({
        async *[Symbol.asyncIterator]() {
            for (let i = 0; i < 5; i++) {
                await delay(30);
                yield { type: 'text_delta', delta: String(i) };
            }
            yield { type: 'done', message: final };
        },
    }));
    const events = [];
    for await (const event of stream) events.push(event);
    assert.equal(events.filter(event => event.type === 'text_delta').length, 5);
    assert.deepEqual(await stream.result(), final);
});

test('provider SDK total timeout is omitted only for managed streams', async () => {
    for (const name of ['openai-responses', 'azure-openai-responses', 'openai-completions', 'anthropic-messages']) {
        const source = await readFile(new URL(`../core/ai/src/api/${name}.js`, import.meta.url), 'utf8');
        assert.match(source, /options\?\.timeoutMs !== undefined && !options\?\._streamIdleManaged\s*\?\s*\{\s*timeout:\s*options\.timeoutMs\s*\}/, name);
    }
});

test('Retry-After accepts numeric and HTTP dates and rejects invalid or past dates', () => {
    const now = Date.parse('Sun, 06 Nov 1994 08:49:00 GMT');
    const parse = value => readRetryAfterMs({ 'retry-after': value }, now);
    assert.equal(parse('1.5'), 1500);
    assert.equal(parse(' Sun, 06 Nov 1994 08:49:37 GMT '), 37000);
    assert.equal(parse('Sunday, 06-Nov-94 08:49:37 GMT'), 37000);
    assert.equal(parse('Sun Nov  6 08:49:37 1994'), 37000);
    assert.equal(parse('not a date'), undefined);
    assert.equal(parse('Sun, 06 Nov 1994 08:48:00 GMT'), undefined);
    assert.equal(readRetryAfterMs({ 'retry-after-ms': '2.1', 'retry-after': '9' }, now), 3);
    assert.equal(parse('999999999999999999999'), Number.MAX_SAFE_INTEGER);
});

test('a long run of doubled backoffs never exceeds the timer limit', () => {
    assert.equal(assistantRetryDelay({}, 2000 * 2 ** 40), MAX_RETRY_TIMER_MS);
    assert.equal(assistantRetryDelay({}, 2000), 2000);
    assert.equal(assistantRetryDelay({ providerRetry: { retryAfterMs: 5000 } }, 2000), 5000);
});
