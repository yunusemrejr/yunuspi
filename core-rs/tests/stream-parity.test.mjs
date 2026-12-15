// The Rust crate yp-ai against core/ai on the same synthetic provider streams: the request
// each sends, the event order and the final assistant message must match.
// Every request is answered by a local server; no provider is contacted.
// Needs `cargo build --example replay -p yp-ai` and an installed root node_modules.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import { zstdDecompressSync } from "node:zlib";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

import { piWithStreamIdle } from "../../core/ai/src/utils/event-stream.js";

const replay = fileURLToPath(new URL(`../target/debug/examples/replay${process.platform === "win32" ? ".exe" : ""}`, import.meta.url));
const APIS = {
	"openai-completions": () => import("../../core/ai/src/api/openai-completions.js"),
	"openai-codex-responses": () => import("../../core/ai/src/api/openai-codex-responses.js"),
};
const COMPARED_HEADERS = ["authorization", "content-type", "x-api-key", "anthropic-version", "anthropic-beta", "x-session-id",
	"session_id", "session-id", "x-client-request-id", "x-session-affinity", "chatgpt-account-id", "originator", "openai-beta", "x-extra"];

let origin, server, replies, requests;
before(async () => {
	assert.ok(existsSync(replay), `build it first: cargo build --example replay -p yp-ai (${replay})`);
	server = createServer((request, response) => {
		const parts = [];
		request.on("data", (part) => parts.push(part)).on("end", () => {
			const raw = Buffer.concat(parts);
			const body = (request.headers["content-encoding"] === "zstd" ? zstdDecompressSync(raw) : raw).toString("utf8");
			requests.push({
				path: request.url,
				headers: Object.fromEntries(COMPARED_HEADERS.filter((name) => request.headers[name] !== undefined).map((name) => [name, request.headers[name]])),
				body: JSON.parse(body),
			});
			const reply = replies[Math.min(requests.length, replies.length) - 1];
			response.writeHead(reply.status ?? 200, { "content-type": reply.status ? "application/json" : "text/event-stream", ...reply.headers });
			response.flushHeaders();
			// `hang` leaves the stream open, `cut` drops the connection before it ends.
			response.write(reply.body ?? "", () => {
				if (reply.cut) setTimeout(() => response.destroy(), 50);
				else if (!reply.hang) response.end();
			});
		});
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	origin = `http://127.0.0.1:${server.address().port}`;
});
after(() => {
	server.closeAllConnections();
	server.close();
});

const plain = (value) => JSON.parse(JSON.stringify(value));

async function javascript({ model, context, options, abortAfter }) {
	const api = await APIS[model.api]();
	const controller = new AbortController();
	const local = async (url, init) => {
		const target = new URL(url.url ?? url);
		const response = await fetch(origin + target.pathname + target.search, init);
		// A fresh Response has no URL, like a direct, unredirected provider call to billing checks.
		return new Response(response.body, { status: response.status, statusText: response.statusText, headers: response.headers });
	};
	// Only the SSE transport is ported; JavaScript would otherwise try a WebSocket first.
	const full = { ...options, signal: controller.signal, fetch: local, transport: "sse" };
	let stream;
	try {
		stream = piWithStreamIdle(model, full, (opts) => api.streamSimple(model, structuredClone(context), opts));
	} catch (error) {
		return { refused: error.message };
	}
	const events = [];
	for await (const { partial, message, error, ...event } of stream) {
		events.push(plain(event));
		if (abortAfter === events.length) controller.abort();
	}
	const result = plain(await stream.result());
	// `streamSimple` refusing before any request is the Rust `prepare` error.
	if (events.length === 1 && result.content.length === 0 && !requests.length) return { refused: result.errorMessage };
	return { events, message: result };
}

function rust(input) {
	return new Promise((resolve, reject) => {
		const child = spawn(replay, [], { stdio: ["pipe", "pipe", "pipe"], timeout: 30_000 });
		let out = "", err = "";
		child.stdout.setEncoding("utf8").on("data", (part) => (out += part));
		child.stderr.setEncoding("utf8").on("data", (part) => (err += part));
		child.on("error", reject);
		child.on("close", (code) => (code === 0 ? resolve(JSON.parse(out)) : reject(new Error(`replay exited ${code}: ${err}`))));
		child.stdin.end(JSON.stringify({ ...input, serveAt: origin }));
	});
}

// Scratch state the JavaScript parser leaves on a message it abandoned, and clock values.
function settle(result) {
	if (!result.message) return result;
	delete result.message.timestamp;
	for (const block of result.message.content) {
		delete block.partialArgs;
		delete block.streamIndex;
	}
	for (const diagnostic of result.message.diagnostics ?? []) delete diagnostic.timestamp;
	return result;
}

async function compare(input, scripted, expect) {
	const run = async (implementation) => {
		replies = scripted;
		requests = [];
		const result = settle(await implementation(input));
		server.closeAllConnections();
		return { result, requests };
	};
	const reference = await run(javascript);
	const candidate = await run(rust);
	assert.deepEqual(candidate.requests, reference.requests, "request");
	assert.deepEqual(candidate.result.events, reference.result.events, "events");
	assert.deepEqual(candidate.result.message, reference.result.message, "message");
	assert.equal(candidate.result.refused, reference.result.refused);
	// A pair of identical failures must not pass for parity.
	if (expect) assert.equal(reference.result.message?.stopReason, expect, reference.result.message?.errorMessage);
	return reference;
}

const sse = (...events) => events.map((data) => `data: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`).join("");

const png = { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" };
const tools = [
	{ name: "write", description: "Write a file", parameters: { type: "object", properties: { path: { type: "string" }, size: { type: "number", default: 1.0 } }, required: ["path"] } },
	{ name: "read", description: "Read a file", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } },
];
const usage = { input: 40, output: 12, cacheRead: 0, cacheWrite: 0, totalTokens: 52, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const longId = `call_abc|fc_${"x".repeat(60)}+/=`;
// A history with everything conversion has to handle: another model's thinking and long ids,
// images, a call without a result, a failed turn and non-ASCII text.
const history = (api, provider, id) => ({
	systemPrompt: "Be brief. Türkçe İ ı 🙂",
	tools,
	messages: [
		{ role: "user", content: [{ type: "text", text: "look" }, png], timestamp: 1 },
		{ role: "assistant", api: "other-api", provider: "other", model: "other-model", usage, stopReason: "toolUse", timestamp: 2, content: [
			{ type: "thinking", thinking: "plan", thinkingSignature: "{\"id\":\"rs_1\"}" },
			{ type: "text", text: "reading", textSignature: "msg_1" },
			{ type: "toolCall", id: longId, name: "read", arguments: { path: "a.txt", size: 2.0 } },
		] },
		{ role: "toolResult", toolCallId: longId, toolName: "read", content: [{ type: "text", text: "contents" }, png], isError: false, timestamp: 3 },
		{ role: "assistant", api, provider, model: id, usage, stopReason: "toolUse", timestamp: 4, content: [
			{ type: "thinking", thinking: "again", thinkingSignature: "reasoning_content" },
			{ type: "text", text: "  " },
			{ type: "toolCall", id: "orphan", name: "write", arguments: {} },
		] },
		{ role: "assistant", api, provider, model: id, usage, stopReason: "error", errorMessage: "boom", timestamp: 5, content: [{ type: "text", text: "half" }] },
		{ role: "user", content: "go on", timestamp: 6 },
	],
});
const simple = { systemPrompt: "sys", messages: [{ role: "user", content: "hi", timestamp: 1 }], tools };

const cost = { input: 0.6, output: 2.5, cacheRead: 0.1, cacheWrite: 0.75 };
const completionsModel = (provider, baseUrl, id, extra = {}) => ({ api: "openai-completions", provider, baseUrl, id, name: id,
	reasoning: true, input: ["text"], cost, contextWindow: 200000, maxTokens: 64000, ...extra });
const openrouter = completionsModel("openrouter", "https://openrouter.ai/api/v1", "qwen/qwen3.8-flash", { input: ["text", "image"] });
const deepseek = completionsModel("deepseek", "https://api.deepseek.com", "deepseek-flash", { cost: { input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0 } });
const custom = completionsModel("custom", "https://llm.example/v1", "local-model", { headers: { "x-extra": "1" } });
const key = { apiKey: "test-key-not-real" };

const chunk = (delta, extra = {}) => ({ id: "cmpl-1", object: "chat.completion.chunk", created: 1796608800, model: "served-model", choices: [{ index: 0, delta }], ...extra });
const finish = (reason, extra = {}) => ({ ...chunk({}), choices: [{ index: 0, delta: {}, finish_reason: reason }], ...extra });
const ok = [{ body: sse(chunk({ content: "ok" }), finish("stop"), "[DONE]") }];
const call = (index, args, id, name) => chunk({ tool_calls: [{ index, ...(id ? { id, type: "function" } : {}), function: { ...(name ? { name } : {}), arguments: args } }] });
const failure = (status, body, headers) => ({ status, body: typeof body === "string" ? body : JSON.stringify(body), headers });

const richStream = sse(
	chunk({ role: "assistant", content: "" }),
	chunk({ reasoning: "Let me ", reasoning_details: [{ type: "reasoning.text", text: "Let me ", index: 0, format: "x" }] }),
	chunk({ reasoning: "think", reasoning_content: "think", reasoning_details: [{ type: "reasoning.text", text: "think", signature: "sig" }, { type: "reasoning.encrypted", data: "ZW5j", id: "r1" }, { type: "unknown" }] }),
	chunk({ content: "Hel" }),
	chunk({ content: "lo 🙂" }),
	call(0, "{\"path\":\"a", "call_1", "read"),
	call(1, "{\"path\":\"b\",\"content\":\"line\nbreak \\q", "call_2", "write"),
	call(0, ".txt\",\"size\":3.0,\"deep\":[1,{\"x\":tr"),
	finish("tool_calls"),
	{ id: "cmpl-1", choices: [], usage: { prompt_tokens: 1000, completion_tokens: 50, total_tokens: 1050, prompt_tokens_details: { cached_tokens: 400, cache_write_tokens: 100 }, completion_tokens_details: { reasoning_tokens: 20 }, cost: 0.0123, is_byok: false } },
	"[DONE]",
);

test("completions: reasoning, text, interleaved tool calls and reported cost", async () => {
	const { result, requests: [request] } = await compare(
		{ model: openrouter, context: history("openai-completions", "openrouter", openrouter.id), options: { ...key, reasoning: "high", sessionId: "s".repeat(80), temperature: 0.5, toolChoice: "auto" } },
		[{ body: richStream }], "toolUse");
	assert.equal(result.message.content.length, 4);
	assert.equal(result.message.usage.cost.source, "provider-reported");
	assert.ok(request.body.messages.length > 5);
});

test("completions: DeepSeek replay, sorted tools, cache hits and time-of-day price", async () => {
	const body = sse(chunk({ reasoning_content: "hm" }), chunk({ content: "done" }), finish("stop", { usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110, prompt_cache_hit_tokens: 60, prompt_cache_miss_tokens: 40, server_tool_use: { tool_search: 2 } } }), "[DONE]");
	await compare({ model: deepseek, context: history("openai-completions", "deepseek", deepseek.id), options: { ...key, reasoning: "medium" } }, [{ body }], "stop");
});

test("completions: DeepSeek finishes when only the stream tail is lost", async () => {
	const last = finish("stop", { usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110, prompt_cache_hit_tokens: 60, prompt_cache_miss_tokens: 40 } });
	await compare({ model: deepseek, context: simple, options: key }, [{ body: sse(chunk({ content: "done" }), last), cut: true }], "stop");
	await compare({ model: deepseek, context: simple, options: key }, [{ body: sse(chunk({ content: "half" })), cut: true }], "error");
});

test("completions: request fields for every thinking dialect and compat flag", async () => {
	const dialects = [
		{ thinkingFormat: "openai" }, { thinkingFormat: "zai", zaiToolStream: true }, { thinkingFormat: "qwen" }, { thinkingFormat: "qwen-chat-template" },
		{ thinkingFormat: "chat-template", supportsReasoningEffort: true, chatTemplateKwargs: { on: { $var: "thinking.enabled" }, level: { $var: "thinking.effort", omitWhenOff: true }, budget: { $var: "thinking.budget" }, fixed: 3 }, supportsThinkingTokenBudget: true },
		{ thinkingFormat: "baseten", chatTemplateArgs: { enable_thinking: { $var: "thinking.enabled" } } }, { thinkingFormat: "deepseek" }, { thinkingFormat: "openrouter", openRouterRouting: { order: ["a"] } },
		{ thinkingFormat: "ant-ling" }, { thinkingFormat: "together" }, { thinkingFormat: "string-thinking" },
		{ requiresToolResultName: true, requiresAssistantAfterToolResult: true, requiresThinkingAsText: true, requiresReasoningContentOnAssistantMessages: true, maxTokensField: "max_tokens", supportsStore: false, supportsUsageInStreaming: false, supportsStrictMode: false, vllmPriority: 2, vercelGatewayRouting: { only: ["x"] } },
		{ sendSessionAffinityHeaders: true, supportsLongCacheRetention: true, deferredToolsMode: "kimi", cacheControlFormat: "anthropic" },
	];
	const context = history("openai-completions", "custom", custom.id);
	context.messages[2].addedToolNames = ["write"];
	for (const compat of dialects) {
		for (const reasoning of ["high", undefined]) {
			const model = { ...custom, compat, input: ["text", "image"], thinkingLevelMap: { off: "none", high: "HIGH" }, samplingParams: { top_p: 0.9 } };
			await compare({ model, context, options: { ...key, ...(reasoning ? { reasoning } : {}), sessionId: "abc", cacheRetention: "long", maxTokens: 5000 } }, ok, "stop");
		}
	}
});

test("completions: host detection and provider-billed cost", async () => {
	for (const [provider, baseUrl] of [["openai", "https://api.openai.com/v1"], ["zai", "https://api.z.ai/v4"], ["cerebras", "https://api.cerebras.ai/v1"], ["moonshotai", "https://api.moonshot.ai/v1"], ["together", "https://api.together.ai/v1"], ["deepinfra", "https://api.deepinfra.com/v1"]]) {
		const body = sse(chunk({ content: "ok" }), finish("stop", { usage: { prompt_tokens: 10, completion_tokens: 2, estimated_cost: 0.5 }, service_tier: "default" }), "[DONE]");
		await compare({ model: completionsModel(provider, baseUrl, "m"), context: simple, options: { ...key, sessionId: "abc", reasoning: "low" } }, [{ body }], "stop");
	}
});

test("completions: length, usage inside the choice and no finish_reason where allowed", async () => {
	const inChoice = { ...chunk({}), choices: [{ index: 0, delta: {}, finish_reason: "length", usage: { prompt_tokens: 9, completion_tokens: 3, cached_tokens: 4 } }] };
	await compare({ model: custom, context: simple, options: key }, [{ body: sse(chunk({ content: "a" }), inChoice) }], "length");
	const lenient = { ...custom, compat: { supportsFinishReason: false } };
	await compare({ model: lenient, context: simple, options: key }, [{ body: sse(call(0, "{}", "c1", "read"), "[DONE]") }], "toolUse");
});

test("completions: errors, rate-limit waits and refusals", async () => {
	const input = { model: openrouter, context: simple, options: key };
	const failures = [
		failure(401, { error: { message: "bad key", code: 401 } }),
		failure(400, { error: { message: "no", metadata: { raw: "upstream said why" } } }),
		failure(503, "upstream unavailable", { "retry-after": "2" }),
		failure(500, ""),
		{ body: sse(chunk({ content: "a" }), { error: { message: "overloaded", metadata: { raw: "detail" } } }) },
		{ body: sse(chunk({ content: "a" })) },
		{ body: sse(chunk({ reasoning: "r", reasoning_details: [{ type: "reasoning.text", text: "r" }] }), finish("content_filter"), "[DONE]") },
	];
	for (const reply of failures) await compare(input, [reply], "error");

	const retried = await compare({ ...input, options: { ...key, maxRetries: 2 } }, [failure(429, { error: { message: "slow" } }, { "retry-after-ms": "20" }), ok[0]], "stop");
	assert.equal(retried.requests.length, 2);
	await compare({ ...input, options: { ...key, maxRetries: 2, maxRetryDelayMs: 1000 } }, [failure(429, { error: { message: "slow" } }, { "retry-after": "30" })], "error");
	await compare({ ...input, options: { ...key, maxRetries: 2 } }, [failure(429, { error: { message: "quota" } }, { "x-should-retry": "false" })], "error");
	const owned = await compare({ ...input, options: { ...key, maxRetries: 2, retryOwner: "session" } }, [failure(500, "x")], "error");
	assert.equal(owned.requests.length, 1);
	await compare({ model: openrouter, context: simple, options: {} }, ok);
	await compare({ model: { ...openrouter, contextWindow: 900 }, context: { messages: [{ role: "user", content: "x".repeat(4000), timestamp: 1 }] }, options: key }, ok);
});

test("completions: abort and both stall budgets", async () => {
	const open = [{ body: sse(chunk({ content: "partial" })), hang: true }];
	await compare({ model: custom, context: simple, options: key, abortAfter: 3 }, open, "aborted");
	await compare({ model: custom, context: simple, options: { ...key, timeoutMs: 700, firstEventTimeoutMs: 400 } }, open, "error");
	await compare({ model: custom, context: simple, options: { ...key, timeoutMs: 2000, firstEventTimeoutMs: 300 } }, [{ body: "", hang: true }], "error");
});

const claims = Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acct-test" }, name: "??>??>??>" })).toString("base64url");
assert.match(claims, /[-_]/);
const codexKey = { apiKey: `header.${claims}.signature` };
const codex = { api: "openai-codex-responses", provider: "openai-codex", baseUrl: "https://chatgpt.example/backend-api", id: "codex-model", name: "codex-model",
	reasoning: true, input: ["text", "image"], cost, contextWindow: 200000, maxTokens: 64000 };
const item = (type, output_index, entry) => ({ type: `response.output_item.${type}`, output_index, item: entry });
const delta = (type, output_index, text) => ({ type: `response.${type}`, output_index, delta: text });
const reasoning = { type: "reasoning", id: "rs_1", summary: [{ type: "summary_text", text: "first" }, { type: "summary_text", text: "second" }] };
const answer = { type: "message", id: "msg_1", role: "assistant", phase: "final_answer", content: [{ type: "output_text", text: "Hello 🙂" }] };
const fnCall = { type: "function_call", id: "fc_1", call_id: "call_1", name: "read", arguments: "{\"path\":\"a.txt\",\"size\":3.0}" };
const completed = (extra = {}, type = "response.completed") => ({ type, response: { id: "resp_1", status: "completed", created_at: 1796608800,
	usage: { input_tokens: 1000, output_tokens: 50, total_tokens: 1050, input_tokens_details: { cached_tokens: 400, cache_write_tokens: 100 }, output_tokens_details: { reasoning_tokens: 20 } }, ...extra } });
const codexStream = sse(
	{ type: "response.created", response: { id: "resp_1", created_at: 1796608800 } },
	item("added", 0, { type: "reasoning", id: "rs_1" }),
	delta("reasoning_summary_text.delta", 0, "first"),
	{ type: "response.reasoning_summary_part.done", output_index: 0 },
	delta("reasoning_text.delta", 0, "second"),
	item("done", 0, reasoning),
	item("added", 1, { type: "message", id: "msg_1", content: [] }),
	delta("output_text.delta", 1, "Hello "),
	delta("refusal.delta", 1, "🙂"),
	item("done", 1, answer),
	item("added", 2, { ...fnCall, arguments: "", namespace: "ns" }),
	delta("function_call_arguments.delta", 2, "{\"path\":\"a"),
	{ type: "response.function_call_arguments.done", output_index: 2, arguments: fnCall.arguments },
	item("done", 2, { ...fnCall, namespace: "ns" }),
	completed({ service_tier: "priority", end_turn: false, output: [{ ...reasoning, encrypted_content: "ZW5j" }] }),
);
const codexOk = [{ body: sse(item("done", 0, answer), completed()) }];

test("codex: reject a substituted Astra model", async () => {
	const astra = { ...codex, id: "gpt-6.3-astra" };
	await compare({ model: astra, context: simple, options: codexKey }, [{ body: sse(completed({ model: "gpt-6.2-astra" })) }], "error");
	await compare({ model: astra, context: simple, options: codexKey }, [{ body: sse(item("done", 0, answer), completed({ model: astra.id })) }], "stop");
});

// Same-model history: signed reasoning, signed text, a namespaced call and a tool loaded later.
const codexHistory = () => {
	const context = history("openai-codex-responses", "openai-codex", codex.id);
	context.messages[3].content = [
		{ type: "thinking", thinking: "t", thinkingSignature: JSON.stringify(reasoning) },
		{ type: "text", text: "signed", textSignature: JSON.stringify({ v: 1, id: "m".repeat(80), phase: "commentary" }) },
		{ type: "text", text: "unsigned" },
		{ type: "toolCall", id: "call_2|fc_2", name: "read", arguments: { path: "b", n: 1.0 }, namespace: "ns" },
	];
	context.messages.splice(4, 0, { role: "toolResult", toolCallId: "call_2|fc_2", toolName: "read", content: [], isError: false, addedToolNames: ["write"], timestamp: 4 });
	return context;
};

test("codex: reasoning, text, a tool call, tiered cost and backfilled encryption", async () => {
	const { result } = await compare({ model: codex, context: simple, options: { ...codexKey, reasoning: "high", sessionId: "s".repeat(80), temperature: 0.2 } }, [{ body: codexStream }], "toolUse");
	assert.equal(result.message.content.length, 3);
	assert.match(result.message.content[0].thinkingSignature, /ZW5j/);
});

test("codex: history conversion and deferred tool modes", async () => {
	for (const compat of [{}, { supportsAdditionalTools: true }, { supportsToolSearch: true, supportsStrictMode: false }]) {
		for (const model of [{ ...codex, compat }, { ...codex, compat, id: "other-codex-model", input: ["text"] }]) {
			await compare({ model, context: codexHistory(), options: codexKey }, codexOk, "stop");
		}
	}
	await compare({ model: { ...codex, thinkingLevelMap: { off: null } }, context: { messages: simple.messages }, options: { ...codexKey, reasoning: "off", cacheRetention: "none", sessionId: "x" } }, codexOk, "stop");
});

test("codex: incomplete, failed and error events", async () => {
	const run = (events, expect) => compare({ model: codex, context: simple, options: codexKey }, [{ body: sse(...events) }], expect);
	const partial = [item("added", 0, { type: "message" }), delta("output_text.delta", 0, "a")];
	await run([...partial, completed({ status: "incomplete", incomplete_details: { reason: "max_output_tokens" } }, "response.incomplete")], "length");
	await run([completed({ status: "incomplete", incomplete_details: { reason: "content_filter" } }, "response.done")], "error");
	await run([completed({ status: "cancelled" })], "error");
	await run([...partial, completed({ status: "failed", error: { code: "server_error", message: "it broke" } }, "response.failed")], "error");
	await run([{ type: "response.failed", response: {} }], "error");
	await run([{ type: "error", code: "context_length_exceeded", message: "too long" }], "error");
	await run([{ type: "error", error: { code: "something_else" } }], "error");
	await run(partial, "error");
});

test("codex: HTTP errors, retries and refusals", async () => {
	const input = { model: codex, context: simple, options: codexKey };
	for (const reply of [
		failure(401, { error: { message: "bad token", code: "invalid_api_key" } }),
		failure(429, { error: { type: "usage_limit_reached", plan_type: "PLUS" } }),
		failure(502, "bad gateway"),
		failure(404, ""),
	]) await compare(input, [reply], "error");
	const retried = await compare({ ...input, options: { ...codexKey, maxRetries: 1 } }, [failure(503, "overloaded", { "retry-after-ms": "20" }), codexOk[0]], "stop");
	assert.equal(retried.requests.length, 2);
	await compare({ ...input, options: { ...codexKey, maxRetries: 1, maxRetryDelayMs: 1000 } }, [failure(429, "slow", { "retry-after": "30" })], "error");
	const spent = await compare({ ...input, options: { ...codexKey, maxRetries: 1 } }, [failure(429, { error: { code: "insufficient_quota", message: "billing" } })], "error");
	assert.equal(spent.requests.length, 1);
	await compare({ model: codex, context: simple, options: {} }, codexOk);
	await compare({ model: codex, context: simple, options: { apiKey: "fake-not-a-token" } }, codexOk);
});

test("codex: abort, stall and a dropped connection", async () => {
	const open = sse(item("added", 0, { type: "message" }), delta("output_text.delta", 0, "partial"));
	await compare({ model: codex, context: simple, options: codexKey, abortAfter: 3 }, [{ body: open, hang: true }], "aborted");
	await compare({ model: codex, context: simple, options: { ...codexKey, timeoutMs: 600 } }, [{ body: open, hang: true }], "error");
	await compare({ model: codex, context: simple, options: codexKey }, [{ body: open, cut: true }], "error");
});

test("OpenRouter DeepSeek affinity survives a changing first message and honors opt-outs", async () => {
	const route = { ...openrouter, id: "deepseek/deepseek-v4-flash" };
	const ok = [{ body: sse(chunk({ content: "done" }), finish("stop"), "[DONE]") }];
	for (const [model, options, expected] of [
		[route, {}, "worker-1"],
		[route, { cacheRetention: "none" }, undefined],
		[route, { sessionId: "x".repeat(257) }, undefined],
		[{ ...route, headers: { "X-Session-Id": "configured" } }, {}, "configured"],
		[{ ...route, compat: { sendSessionAffinityHeaders: false } }, {}, undefined],
		[{ ...route, baseUrl: "https://openrouter.ai.example/api/v1" }, {}, undefined],
		[deepseek, {}, undefined],
		[route, { headers: { "x-session-id": "override" } }, "override"],
	]) {
		for (const content of ["original", "compacted"]) {
			const { requests: [request] } = await compare({ model, context: { ...simple, tools: content === "original" ? tools : [...tools].reverse(), messages: [{ role: "user", content, timestamp: 1 }] },
				options: { ...key, sessionId: "worker-1", ...options } }, ok, "stop");
			assert.equal(request.headers["x-session-id"], expected);
			assert.deepEqual(request.body.tools.map(tool => tool.function.name), ["read", "write"]);
			assert.equal(request.body.prompt_cache_key, undefined);
			assert.equal(request.body.provider, undefined);
		}
	}
});
