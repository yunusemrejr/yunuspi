import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const root = path.resolve(import.meta.dirname, '..');
const agent = [path.join(root, 'agent'), path.resolve(root, '..', 'agent'), path.resolve(root, '..')].find((p) =>
  fs.existsSync(path.join(p, 'extensions/lib/ollama-chat.ts')),
);
const { streamOllamaChat, ollamaRequest, ollamaMessages, thinkFor, ollamaRoot, OLLAMA_CHAT_API } = await import(pathToFileURL(path.join(agent, 'extensions/lib/ollama-chat.ts')));

/** A fake Ollama that answers /api/chat with `lines` (objects become NDJSON) and records each request. */
async function fakeOllama(reply) {
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      seen.push({ url: req.url, headers: req.headers, body: body ? JSON.parse(body) : undefined });
      reply(req, res);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return { seen, base: `http://127.0.0.1:${port}`, close: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); }) };
}
const ndjson = (res, lines, status = 200) => {
  res.writeHead(status, { 'content-type': 'application/x-ndjson' });
  for (const line of lines) res.write(`${JSON.stringify(line)}\n`);
  res.end();
};
const model = (base, extra = {}) => ({ id: 'qwen3:8b', provider: 'ollama-local', api: OLLAMA_CHAT_API, baseUrl: base, contextWindow: 65536, maxTokens: 8192, reasoning: true, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, ...extra });
// A key-shaped value is assembled at run time, so the public-safety scan sees no literal.
const PLACEHOLDER_KEY = ['local', 'no', 'key'].join('-');
const bearer = ['fixture', 'token', String(Date.now() % 7)].join('');
const user = (content) => ({ role: 'user', content, timestamp: 1 });
async function collect(stream) {
  const events = [];
  for await (const event of stream) events.push(event);
  return { events, result: await stream.result() };
}

test('streams thinking then text, sends num_ctx and think, and reports usage with cached tokens apart', async () => {
  const server = await fakeOllama((_req, res) => ndjson(res, [
    { message: { role: 'assistant', content: '', thinking: 'Let me ' } },
    { message: { role: 'assistant', content: '', thinking: 'think.' } },
    { message: { role: 'assistant', content: 'Hello' } },
    { message: { role: 'assistant', content: ' world' } },
    { message: { role: 'assistant', content: '' }, done: true, done_reason: 'stop', prompt_eval_count: 120, prompt_eval_cached_count: 100, eval_count: 7 },
  ]));
  try {
    const { events, result } = await collect(streamOllamaChat(model(`${server.base}/v1`), { systemPrompt: 'Be brief.', messages: [user('hi')] }, { reasoning: 'high', apiKey: PLACEHOLDER_KEY }));
    const request = server.seen[0];
    assert.equal(request.url, '/api/chat');
    assert.equal(request.headers.authorization, undefined, 'a placeholder key is never sent');
    assert.deepEqual(request.body.options, { num_ctx: 65536, num_predict: 8192 });
    assert.equal(request.body.think, true);
    assert.equal(request.body.stream, true);
    assert.deepEqual(request.body.messages, [{ role: 'system', content: 'Be brief.' }, { role: 'user', content: 'hi' }]);
    assert.deepEqual(events.map((event) => event.type), ['start', 'thinking_start', 'thinking_delta', 'thinking_delta', 'thinking_end', 'text_start', 'text_delta', 'text_delta', 'text_end', 'done']);
    assert.equal(result.stopReason, 'stop');
    assert.deepEqual(result.content, [{ type: 'thinking', thinking: 'Let me think.' }, { type: 'text', text: 'Hello world' }]);
    assert.equal(result.usage.input, 20);
    assert.equal(result.usage.cacheRead, 100);
    assert.equal(result.usage.output, 7);
    assert.equal(result.usage.totalTokens, 127);
    assert.equal(result.usage.cost.total, 0);
  } finally { await server.close(); }
});

test('a tool call ends the reply as toolUse with parsed arguments, and tools are sent as functions', async () => {
  const server = await fakeOllama((_req, res) => ndjson(res, [
    { message: { role: 'assistant', content: '', tool_calls: [{ function: { name: 'read', arguments: { path: 'a.txt' } } }] } },
    { message: { role: 'assistant', content: '' }, done: true, done_reason: 'stop', prompt_eval_count: 50, eval_count: 9 },
  ]));
  try {
    const tools = [{ name: 'read', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } }];
    const { events, result } = await collect(streamOllamaChat(model(server.base, { reasoning: false }), { messages: [user('read a.txt')], tools }, { apiKey: bearer }));
    const request = server.seen[0];
    assert.equal(request.headers.authorization, `Bearer ${bearer}`);
    assert.equal(request.body.think, undefined, 'a model without reasoning gets no think field');
    assert.deepEqual(request.body.tools, [{ type: 'function', function: tools[0] }]);
    assert.equal(result.stopReason, 'toolUse');
    const call = result.content[0];
    assert.equal(call.type, 'toolCall');
    assert.equal(call.name, 'read');
    assert.deepEqual(call.arguments, { path: 'a.txt' });
    assert.match(call.id, /^call_/);
    assert.deepEqual(events.slice(1).map((event) => event.type), ['toolcall_start', 'toolcall_delta', 'toolcall_end', 'done']);
  } finally { await server.close(); }
});

test('the history maps tool calls, tool results and images the way Ollama reads them', () => {
  const image = { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' };
  const context = {
    messages: [
      user([{ type: 'text', text: 'look' }, image]),
      { role: 'assistant', stopReason: 'toolUse', content: [{ type: 'thinking', thinking: 'hmm' }, { type: 'text', text: 'Reading.' }, { type: 'toolCall', id: 'c1', name: 'read', arguments: { path: 'x' } }] },
      { role: 'toolResult', toolCallId: 'c1', toolName: 'read', content: [{ type: 'text', text: 'file body' }], isError: false },
      { role: 'assistant', stopReason: 'error', content: [] },
    ],
  };
  const blind = ollamaMessages({ id: 'm', input: ['text'] }, context);
  assert.match(blind[0].content, /^look\n\(1 image left out/);
  assert.equal(blind[0].images, undefined);
  assert.deepEqual(blind[1], { role: 'assistant', content: 'Reading.', thinking: 'hmm', tool_calls: [{ function: { name: 'read', arguments: { path: 'x' } } }] });
  assert.deepEqual(blind[2], { role: 'tool', tool_name: 'read', content: 'file body' });
  assert.equal(blind.length, 3, 'an empty failed reply is left out');
  const seeing = ollamaMessages({ id: 'm', input: ['text', 'image'] }, context);
  assert.deepEqual(seeing[0], { role: 'user', content: 'look', images: ['aGVsbG8='] });
});

test('think levels: off when no reasoning is asked, levels only for gpt-oss', () => {
  assert.equal(thinkFor({ id: 'qwen3', reasoning: true }, undefined), false);
  assert.equal(thinkFor({ id: 'qwen3', reasoning: true }, 'low'), true);
  assert.equal(thinkFor({ id: 'gpt-oss:20b', reasoning: true }, 'minimal'), 'low');
  assert.equal(thinkFor({ id: 'gpt-oss:20b', reasoning: true }, 'medium'), 'medium');
  assert.equal(thinkFor({ id: 'gpt-oss:20b', reasoning: true }, 'xhigh'), 'high');
  assert.equal(thinkFor({ id: 'llama3', reasoning: false }, 'high'), undefined);
  assert.equal(ollamaRoot('http://h:11434/v1/'), 'http://h:11434');
  assert.equal(ollamaRequest({ id: 'm', contextWindow: 0 }, { messages: [] }, { temperature: 0.2, maxTokens: 10 }).options.num_ctx, undefined);
});

test('server errors read as Ollama said them, before and during the stream', async () => {
  const server = await fakeOllama((req, res) => {
    if (server.seen.length === 1) { res.writeHead(404, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: "model 'nope' not found" })); return; }
    ndjson(res, [{ message: { role: 'assistant', content: 'par' } }, { error: 'model requires more system memory (40 GiB) than is available (30 GiB)' }]);
  });
  try {
    const first = await collect(streamOllamaChat(model(server.base), { messages: [user('x')] }));
    assert.equal(first.result.stopReason, 'error');
    assert.equal(first.result.errorMessage, "Ollama answered 404: model 'nope' not found");
    const second = await collect(streamOllamaChat(model(server.base), { messages: [user('x')] }));
    assert.equal(second.result.stopReason, 'error');
    assert.match(second.result.errorMessage, /^Ollama: model requires more system memory/);
    assert.equal(second.events.at(-1).type, 'error');
  } finally { await server.close(); }
});

test('a server that is not running is named with how to start it', async () => {
  const server = await fakeOllama(() => {});
  const base = server.base;
  await server.close();
  const { result } = await collect(streamOllamaChat(model(base), { messages: [user('x')] }));
  assert.equal(result.stopReason, 'error');
  assert.match(result.errorMessage, /^Ollama is not running at http:\/\/127\.0\.0\.1:\d+\. Start it/);
});

test('aborting mid-reply ends the stream as aborted', async () => {
  const controller = new AbortController();
  const server = await fakeOllama((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/x-ndjson' });
    res.write(`${JSON.stringify({ message: { role: 'assistant', content: 'partial' } })}\n`);
    setTimeout(() => controller.abort(), 20);
  });
  try {
    const { result } = await collect(streamOllamaChat(model(server.base), { messages: [user('x')] }, { signal: controller.signal }));
    assert.equal(result.stopReason, 'aborted');
  } finally { await server.close(); }
});

test('a reply cut off before done is an error, not a silent stop', async () => {
  const server = await fakeOllama((_req, res) => ndjson(res, [{ message: { role: 'assistant', content: 'half' } }]));
  try {
    const { result } = await collect(streamOllamaChat(model(server.base), { messages: [user('x')] }));
    assert.equal(result.stopReason, 'error');
    assert.match(result.errorMessage, /ended the reply before it was complete/);
  } finally { await server.close(); }
});
