// Ollama's native chat API (/api/chat), used for every Ollama server in place of its OpenAI-compatible endpoint.
// The OpenAI endpoint cannot set the context length and cuts a longer prompt silently at the server's default
// (4K to 256K by VRAM); here every request carries `options.num_ctx`, the context the model is registered with.
// Under the Rust core this api id is not native, so requests run in the extension host through this stream.
import { calculateCost, createAssistantMessageEventStream } from '@yunuspi/ai';
import { OLLAMA_CHAT_API } from './local-models.ts';

export { OLLAMA_CHAT_API };

/** Keys local servers are registered with when none is configured; never sent as a bearer token. */
const PLACEHOLDER_KEYS = new Set(['local-no-key', 'ollama']);
/** A server error body is read up to this many bytes, enough for Ollama's `{"error": "..."}`. */
const MAX_ERROR_BYTES = 4096;
/** One NDJSON line longer than this is not an Ollama chunk. */
const MAX_LINE_BYTES = 8 * 1024 * 1024;

type Json = Record<string, any>;

/** The server root an Ollama model is registered with; an `/v1` OpenAI base is accepted too. */
export function ollamaRoot(baseUrl: string): string {
  return String(baseUrl ?? '').replace(/\/+$/, '').replace(/\/v1$/, '');
}

/** `think` for a reasoning model: gpt-oss takes a level, the others on or off. Undefined reasoning means off. */
export function thinkFor(model: Json, reasoning: string | undefined): boolean | string | undefined {
  if (!model.reasoning) return undefined;
  if (!reasoning) return false;
  if (!/gpt-oss/i.test(model.id)) return true;
  return reasoning === 'minimal' || reasoning === 'low' ? 'low' : reasoning === 'medium' ? 'medium' : 'high';
}

const textOf = (parts: any): string =>
  typeof parts === 'string' ? parts : Array.isArray(parts) ? parts.filter((part) => part?.type === 'text').map((part) => part.text).join('\n') : '';
const imagesOf = (parts: any): string[] =>
  Array.isArray(parts) ? parts.filter((part) => part?.type === 'image' && typeof part.data === 'string').map((part) => part.data) : [];

/** The conversation in Ollama's message shape. Images go only to a model that reads them. */
export function ollamaMessages(model: Json, context: Json): Json[] {
  const vision = Array.isArray(model.input) && model.input.includes('image');
  const messages: Json[] = [];
  if (context.systemPrompt) messages.push({ role: 'system', content: context.systemPrompt });
  const withImages = (message: Json, parts: any): Json => {
    const images = imagesOf(parts);
    if (!images.length) return message;
    if (vision) return { ...message, images };
    return { ...message, content: `${message.content}${message.content ? '\n' : ''}(${images.length} image${images.length === 1 ? '' : 's'} left out: this model does not read images)` };
  };
  for (const message of context.messages ?? []) {
    if (message.role === 'user') {
      messages.push(withImages({ role: 'user', content: textOf(message.content) }, message.content));
    } else if (message.role === 'assistant') {
      // A failed or cancelled reply with nothing in it is not part of the conversation.
      if ((message.stopReason === 'error' || message.stopReason === 'aborted') && !message.content?.length) continue;
      const blocks = Array.isArray(message.content) ? message.content : [];
      const out: Json = { role: 'assistant', content: blocks.filter((block: any) => block.type === 'text').map((block: any) => block.text).join('') };
      const thinking = blocks.filter((block: any) => block.type === 'thinking' && !block.redacted).map((block: any) => block.thinking).join('');
      if (thinking) out.thinking = thinking;
      const calls = blocks.filter((block: any) => block.type === 'toolCall');
      if (calls.length) out.tool_calls = calls.map((call: any) => ({ function: { name: call.name, arguments: call.arguments ?? {} } }));
      messages.push(out);
    } else if (message.role === 'toolResult') {
      messages.push(withImages({ role: 'tool', tool_name: message.toolName, content: textOf(message.content) }, message.content));
    }
  }
  return messages;
}

/** The request body. `num_ctx` is always the registered context, so the server never cuts the prompt silently. */
export function ollamaRequest(model: Json, context: Json, options: Json = {}): Json {
  const body: Json = { model: model.id, messages: ollamaMessages(model, context), stream: true };
  if (context.tools?.length) {
    body.tools = context.tools.map((tool: Json) => ({ type: 'function', function: { name: tool.name, description: tool.description, parameters: tool.parameters } }));
  }
  const think = thinkFor(model, options.reasoning);
  if (think !== undefined) body.think = think;
  const numPredict = options.maxTokens ?? model.maxTokens;
  body.options = {
    ...(Number.isInteger(model.contextWindow) && model.contextWindow > 0 ? { num_ctx: model.contextWindow } : {}),
    ...(Number.isInteger(numPredict) && numPredict > 0 ? { num_predict: numPredict } : {}),
    ...(typeof options.temperature === 'number' ? { temperature: options.temperature } : {}),
  };
  return body;
}

/** What a failed request reads as: Ollama's own error text, or where the server was looked for. */
function failureText(root: string, status: number | undefined, body: string, error?: any): string {
  if (status === undefined) {
    const code = error?.cause?.code ?? error?.code;
    if (code === 'ECONNREFUSED' || code === 'ENOTFOUND' || code === 'EHOSTUNREACH') {
      return `Ollama is not running at ${root}. Start it (Settings > Local models > Start, or /local-models start), then send again.`;
    }
    return `Ollama at ${root} could not be reached: ${error?.message ?? String(error)}`;
  }
  let message = body.trim();
  try { message = JSON.parse(body)?.error ?? message; } catch { /* plain text body */ }
  return `Ollama answered ${status}: ${String(message).slice(0, 500) || 'no details'}`;
}

async function readBounded(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const decoder = new TextDecoder();
  let text = '';
  while (text.length < MAX_ERROR_BYTES) {
    const { value, done } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
  }
  await reader.cancel().catch(() => {});
  return text.slice(0, MAX_ERROR_BYTES);
}

let callCounter = 0;

/** Streams one reply from Ollama's /api/chat as the harness's assistant message events. */
export function streamOllamaChat(model: Json, context: Json, options: Json = {}) {
  const stream = createAssistantMessageEventStream();
  const root = ollamaRoot(model.baseUrl);
  const output: Json = {
    role: 'assistant', content: [], api: model.api, provider: model.provider, model: model.id,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: 'stop', timestamp: Date.now(),
  };
  const fail = (reason: 'error' | 'aborted', message: string) => {
    output.stopReason = reason;
    output.errorMessage = message;
    stream.push({ type: 'error', reason, error: output });
    stream.end();
  };

  void (async () => {
    const signal: AbortSignal | undefined = options.signal;
    let open: { type: 'text' | 'thinking'; index: number } | undefined;
    const close = () => {
      if (!open) return;
      const block = output.content[open.index];
      stream.push(open.type === 'text'
        ? { type: 'text_end', contentIndex: open.index, content: block.text, partial: output }
        : { type: 'thinking_end', contentIndex: open.index, content: block.thinking, partial: output });
      open = undefined;
    };
    const append = (type: 'text' | 'thinking', delta: string) => {
      if (!delta) return;
      if (open?.type !== type) {
        close();
        output.content.push(type === 'text' ? { type: 'text', text: '' } : { type: 'thinking', thinking: '' });
        open = { type, index: output.content.length - 1 };
        stream.push({ type: type === 'text' ? 'text_start' : 'thinking_start', contentIndex: open.index, partial: output });
      }
      const block = output.content[open.index];
      if (type === 'text') block.text += delta; else block.thinking += delta;
      stream.push({ type: type === 'text' ? 'text_delta' : 'thinking_delta', contentIndex: open.index, delta, partial: output });
    };
    const toolCall = (call: Json) => {
      const fn = call?.function;
      if (!fn || typeof fn.name !== 'string') return;
      close();
      let args = fn.arguments ?? {};
      if (typeof args === 'string') { try { args = JSON.parse(args); } catch { args = {}; } }
      const block = { type: 'toolCall', id: typeof call.id === 'string' && call.id ? call.id : `call_${Date.now().toString(36)}_${++callCounter}`, name: fn.name, arguments: args };
      output.content.push(block);
      const index = output.content.length - 1;
      stream.push({ type: 'toolcall_start', contentIndex: index, partial: output });
      stream.push({ type: 'toolcall_delta', contentIndex: index, delta: JSON.stringify(args), partial: output });
      stream.push({ type: 'toolcall_end', contentIndex: index, toolCall: block, partial: output });
    };

    // Cancelled on every way out, so a failed or finished reply never leaves the server generating.
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      let body = ollamaRequest(model, context, options);
      const next = await options.onPayload?.(body, model);
      if (next !== undefined) body = next;
      const apiKey = typeof options.apiKey === 'string' && !PLACEHOLDER_KEYS.has(options.apiKey) ? options.apiKey : undefined;
      const headers: Record<string, string> = { 'content-type': 'application/json', ...(model.headers ?? {}), ...(options.headers ?? {}) };
      if (apiKey && !Object.keys(headers).some((name) => name.toLowerCase() === 'authorization')) headers.authorization = `Bearer ${apiKey}`;
      stream.push({ type: 'start', partial: output });

      let response: Response;
      try {
        response = await fetch(`${root}/api/chat`, { method: 'POST', headers, body: JSON.stringify(body), signal, redirect: 'error' });
      } catch (error: any) {
        if (signal?.aborted) return fail('aborted', 'Request was aborted');
        return fail('error', failureText(root, undefined, '', error));
      }
      await options.onResponse?.({ status: response.status, headers: Object.fromEntries(response.headers) }, model);
      if (!response.ok) return fail('error', failureText(root, response.status, await readBounded(response)));
      if (!response.body) return fail('error', `Ollama at ${root} sent an empty reply.`);

      reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let final: Json | undefined;
      const handle = (line: string) => {
        if (!line.trim()) return;
        const chunk = JSON.parse(line);
        if (chunk.error) throw Object.assign(new Error(String(chunk.error)), { fromServer: true });
        const message = chunk.message ?? {};
        if (typeof message.thinking === 'string') append('thinking', message.thinking);
        if (typeof message.content === 'string') append('text', message.content);
        if (Array.isArray(message.tool_calls)) for (const call of message.tool_calls) toolCall(call);
        if (chunk.done) final = chunk;
      };
      while (!final) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        if (buffer.length > MAX_LINE_BYTES) throw new Error('Ollama sent a reply line that is too long.');
        let newline;
        while (!final && (newline = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          handle(line);
        }
      }
      if (!final && buffer.trim()) handle(buffer);
      if (!final) {
        if (signal?.aborted) return fail('aborted', 'Request was aborted');
        return fail('error', `Ollama at ${root} ended the reply before it was complete.`);
      }
      close();
      const cached = Number.isInteger(final.prompt_eval_cached_count) ? final.prompt_eval_cached_count : 0;
      output.usage.input = Number.isInteger(final.prompt_eval_count) ? Math.max(0, final.prompt_eval_count - cached) : 0;
      output.usage.cacheRead = cached;
      output.usage.output = Number.isInteger(final.eval_count) ? final.eval_count : 0;
      output.usage.totalTokens = output.usage.input + output.usage.cacheRead + output.usage.output;
      calculateCost(model as any, output.usage);
      output.rawStopReason = final.done_reason;
      output.stopReason = output.content.some((block: Json) => block.type === 'toolCall') ? 'toolUse' : final.done_reason === 'length' ? 'length' : 'stop';
      stream.push({ type: 'done', reason: output.stopReason, message: output });
      stream.end();
    } catch (error: any) {
      if (signal?.aborted || error?.name === 'AbortError') return fail('aborted', 'Request was aborted');
      fail('error', error?.fromServer ? `Ollama: ${error.message}` : `Ollama reply could not be read: ${error?.message ?? String(error)}`);
    } finally {
      await reader?.cancel().catch(() => {});
    }
  })();
  return stream;
}
