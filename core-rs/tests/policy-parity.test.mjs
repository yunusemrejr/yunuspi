// The Rust retry, overflow and compaction rules answer exactly as the JavaScript core.
// Needs `npm run build:core` and cargo. All content here is synthetic.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as retry from "../../core/ai/src/utils/retry.js";
import { getOverflowPatterns, isContextOverflow, isRecoverableLength } from "../../core/ai/src/utils/overflow.js";
import { captureProviderRetryAdvice, readRetryAfterMs, retryProviderRequest, setSharedProviderCooldown } from "../../core/ai/src/utils/provider-retry.js";
import * as compaction from "../../core/coding-agent/src/core/compaction/compaction.js";
import * as utils from "../../core/coding-agent/src/core/compaction/utils.js";
import * as branch from "../../core/coding-agent/src/core/compaction/branch-summarization.js";
import { convertToLlm } from "../../core/coding-agent/src/core/messages.js";
import { buildSessionContext } from "../../core/coding-agent/src/core/session-manager.js";

const workspace = fileURLToPath(new URL("..", import.meta.url));
execFileSync("cargo", ["build", "--quiet", "--locked", "-p", "yp-policy", "--example", "policy-run"], {
  cwd: workspace,
  stdio: "inherit",
});
const target = path.resolve(workspace, process.env.CARGO_TARGET_DIR ?? "target");
const runner = path.join(target, "debug", "examples", process.platform === "win32" ? "policy-run.exe" : "policy-run");

// JSON carries both sides, so `undefined` and non-finite numbers read the same. A Rust string
// holds no half of a surrogate pair; the JavaScript providers strip those before sending.
const plain = (value) => JSON.parse(JSON.stringify(value ?? null), (_key, item) => (typeof item === "string" ? item.replace(/\p{Surrogate}/gu, "") : item));
const rust = (cases) => JSON.parse(execFileSync(runner, { input: JSON.stringify(cases), maxBuffer: 64 << 20 }).toString());

async function same(cases, javascript) {
  const actual = rust(cases);
  assert.equal(actual.length, cases.length);
  for (const [i, item] of cases.entries()) {
    assert.deepStrictEqual(actual[i], plain(await javascript(structuredClone(item))), `case ${i}: ${JSON.stringify(item).slice(0, 400)}`);
  }
}

const errors = [
  // Account limits.
  "GoUsageLimitError", "FreeUsageLimitError: 429", "Monthly usage limit reached", "enable available balance usage 429",
  "429 insufficient_quota", "out of budget", "Quota exceeded (429)", "billing hard limit, 429",
  // Transient failures.
  "Overloaded", "rate limit", "rate_limit_error", "RateLimit", "Too Many Requests", "429 status", "500 oops", "502 bad", "503 x", "504", "524", "525",
  "service unavailable", "ServiceUnavailable", "The model is temporarily unavailable", "server is busy", "server busy", "Our servers are currently busy",
  "Model is at capacity", "slow_down", "Request rate increased too quickly", "upstream error", "upstream request failed", "upstream_stream",
  "upstream HTTP/2 stream failed", "upstream provider returned an error", "The server ended the response before it was complete",
  "The connection to the provider was reset", "stream disconnected before completion", "connection limit reached",
  "websocket_connection_limit_reached", "Connection closed", "read ECONNRESET", "write EPIPE", "connect ETIMEDOUT", "server_error", "InternalError",
  "Provider returned error", "exceeded request buffer limit while retrying upstream", "network error", "Connection error.", "connection refused",
  "connection lost", "other side closed", "fetch failed", "getaddrinfo EAI", "ENOTFOUND host", "EAI_AGAIN", "upstream connect error",
  "reset before headers", "socket hang up", "The socket connection was closed unexpectedly", "Request timed out.", "time out", "timed out", "Timeout",
  "terminated", "websocket closed", "WebSocket error", "websocket_error", "stream ended without finish_reason", "stream ended before message_stop",
  "stream ended before a terminal response event", "http2 request did not get a response", "Server requested 90s retry delay", "You can retry your request",
  "please try your request again", "Please retry your request", "ResourceExhausted", "JSON error injected into SSE stream", "stream_read_error",
  "Provider finish_reason: error", "Provider returned no actionable content", "h2 protocol error: error reading a body from connection",
  // Deterministic rejections.
  "502 data_inspection_failed", "inappropriate content 500", "content inspection timeout", "content filter terminated", "content moderation 503",
  "invalid request 500", "invalid_parameters timeout", "invalid-argument 429", "unsupported parameter 500", "unrecognized request argument 502",
  // Overflow, one or more per pattern.
  "prompt is too long: 213462 tokens > 200000 maximum", '413 {"error":{"type":"request_too_large"}}', "request_too_large", "REQUEST_TOO_LARGE:",
  "bad_request_too_large_field", "request_too_largest", "xrequest_too_large request_too_large", "érequest_too_largeé", "decoded body exceeds 104857600 bytes",
  "input is too long for requested model", "Your input exceeds the context window of this model", "exceeds the model's maximum context length of 131,072 tokens",
  "Input length (265330) exceeds model's maximum context length (262144).", "exceeds maximum context length (1)",
  "The input token count (1196265) exceeds the maximum number of tokens allowed (1048575)", "input token count\nexceeds the maximum",
  "maximum prompt length is 131072 but the request contains 537812", "Please reduce the length of the messages or completion",
  "maximum context length is 8192 tokens", "exceeds the maximum allowed input length of 1,000 tokens", "The input (9 tokens) is longer than the model's context length (8 tokens).",
  "prompt token count of 9 exceeds the limit of 8", "the request exceeds the available context size, try increasing it",
  "tokens to keep from the initial prompt is greater than the context length", "invalid params, context window exceeds limit",
  "Your request exceeded model token limit: 8 (requested: 9)", "too large for model with 32768 maximum context length",
  "Prompt has 5,000 tokens, but the configured context size is 4,096 tokens", "model_context_window_exceeded", "prompt too long; exceeded max context length by 5",
  "prompt too long; exceeded context length", "Range of input length should be [1, 8]", "context_length_exceeded", "Context length exceeded",
  "too many tokens", "maximum context length", "token limit exceeded", "400 status code (no body)", "413 (no body)", "400(no body)",
  // False positives.
  "Throttling error: Too many tokens, please wait", "Service unavailable: too many tokens", "rate limit: too many tokens", "too many requests, maximum context length",
  "note: Throttling error: too many tokens", "422 status code (no body)", "x 400 status code (no body)", "maximum prompt length is unknown",
  "exceeds the limit of the plan", "invalid api key", "401 Unauthorized", "model not found", "code 4290", "id 15039", "ſlow_down", "\u212Billed out", "",
];

const assistant = (extra) => ({ role: "assistant", content: [], stopReason: "error", provider: "openai", ...extra });
const usage = (input, output, cacheRead = 0) => ({ input, output, cacheRead, cacheWrite: 0, totalTokens: input + output + cacheRead, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.5 } });

test("every JavaScript pattern is exercised", () => {
  const source = fs.readFileSync(new URL("../../core/ai/src/utils/retry.js", import.meta.url), "utf8");
  const lists = [...source.matchAll(/buildProviderErrorPattern\(\[([\s\S]*?)\]\);/g)].map((m) => m[1].replace(/^\s*\/\/.*$/gm, ""));
  const listed = lists.flatMap((list) => [...list.matchAll(/"((?:\\.|[^"\\])*)"/g)].map((m) => new RegExp(m[1], "i")));
  assert.ok(listed.length > 60);
  for (const pattern of [...listed, ...getOverflowPatterns()]) {
    assert.ok(errors.some((error) => pattern.test(error)), `no case for ${pattern}`);
  }
});

test("classification and delays", async () => {
  const cases = [];
  for (const errorMessage of errors) {
    for (const text of [errorMessage, errorMessage.toUpperCase()]) cases.push({ message: assistant({ errorMessage: text }) });
  }
  for (const providerRetry of [
    { status: 408 }, { status: 409 }, { status: 429 }, { status: 500 }, { status: 503 }, { status: 599 }, { status: 600 }, { status: 400 }, { status: 502.5 },
    { retryAllowed: true }, { retryAllowed: false, status: 500 }, { responseBodyInterrupted: true, status: 429 },
    { retryAfterMs: 10 }, { retryAfterMs: 5000.5 }, { retryAfterMs: 61_000 }, { retryAfterMs: -1 }, { retryAfterMs: "5" }, { retryAfterMs: 3e9 },
  ]) {
    for (const extra of [{}, { maxDelay: 0 }, { maxDelay: 4000 }, { until: 1_030_000 }, { until: 1_090_000 }, { windowUntil: 1_010_000, attempt: 2 }]) {
      cases.push({ message: assistant({ providerRetry, errorMessage: "nope" }), ...extra });
    }
    cases.push({ message: assistant({ providerRetry, errorMessage: "insufficient_quota" }) });
  }
  for (const [status, errorMessage] of [
    [400, "permission denied: unknown model"], [400, "credit balance is too low"], [400, "invalid_request_error: forbidden"], [500, "unauthorized upstream"],
    [429, "forbidden"], [429, "insufficient_quota"], [422, "model not found"], [413, "request_too_large"], [404, "permission denied"], [403, "rate limit"],
    [408, "timed out"], [undefined, "Unauthorized"], [undefined, "no endpoints found for x"], [undefined, "request_too_large"],
  ]) cases.push({ message: assistant({ providerRetry: status === undefined ? {} : { status }, errorMessage }) });
  for (const attempt of [0, 1, 2, 3]) cases.push({ message: assistant({ provider: "ant-ling", errorMessage: "429" }), attempt });
  for (const content of [[], [{ type: "thinking", thinking: "x" }], [{ type: "text", text: " \n\uFEFF" }], [{ type: "text", text: "\u0085" }], [{ type: "text", text: "ok" }], [{ type: "toolCall" }]]) {
    cases.push({ message: assistant({ stopReason: "stop", content }) });
    cases.push({ message: assistant({ stopReason: "stop", content, errorMessage: "kept" }) });
  }
  for (const [stopReason, tokens, window] of [
    ["stop", usage(900, 5, 200), 1000], ["stop", usage(900, 5), 1000], ["length", usage(990, 0), 1000], ["length", usage(980, 0), 1000],
    ["length", usage(990, 1), 1000], ["error", usage(2000, 0), 1000], ["stop", usage(2000, 0), 0], ["aborted", usage(2000, 0), 10],
  ]) {
    cases.push({ message: assistant({ stopReason, usage: tokens, content: [{ type: "text", text: "a" }] }), window, desired: 4 });
  }
  for (const item of cases) Object.assign(item, { op: "classify" });
  const now = Date.now;
  Date.now = () => 1_000_000;
  try {
    await same(cases, (item) => {
      const message = item.message;
      if (item.until !== undefined) setSharedProviderCooldown(message, item.until);
      const out = {
        overflow: isContextOverflow(message, item.window),
        recoverable: isRecoverableLength(message, item.desired ?? 0),
        cooldown: retry.usesProviderCooldown(message),
        delay: retry.assistantRetryDelay(message, 2000, item.maxDelay),
        cooldownDelay: retry.assistantCooldownRetryDelay(message, item.attempt ?? 0, item.maxDelay, item.windowUntil),
      };
      out.retryable = retry.isRetryableAssistantError(message);
      out.after = message;
      out.failure = retry.failureKind(message);
      out.describe = retry.describeFailure(message);
      return { delay: null, cooldownDelay: null, ...plain(out) };
    });
  } finally {
    Date.now = now;
  }
});

/** Runs `work` on a clock that only timers move. */
async function virtualTime(start, abortAt, work) {
  const real = { now: Date.now, set: globalThis.setTimeout, clear: globalThis.clearTimeout, random: Math.random };
  const controller = new AbortController();
  const waits = [];
  let clock = start;
  Date.now = () => clock;
  Math.random = () => 0.5;
  globalThis.clearTimeout = () => {};
  globalThis.setTimeout = (done, ms) => {
    waits.push(ms);
    if (abortAt !== undefined && abortAt <= clock + ms) {
      clock = Math.max(clock, abortAt);
      queueMicrotask(() => controller.abort());
    } else {
      clock += ms;
      queueMicrotask(done);
    }
    return 0;
  };
  try {
    return await work(controller.signal, () => clock, waits);
  } finally {
    Date.now = real.now;
    Math.random = real.random;
    globalThis.setTimeout = real.set;
    globalThis.clearTimeout = real.clear;
  }
}

test("retry loop", async () => {
  const failed = (errorMessage, extra) => ({ message: assistant({ errorMessage, ...extra }) });
  const done = { message: assistant({ stopReason: "stop", content: [{ type: "text", text: "ok" }] }) };
  const empty = { message: assistant({ stopReason: "stop" }) };
  const policy = { enabled: true, maxRetries: 2, baseDelayMs: 100 };
  const cases = [
    { responses: [done], policy },
    { responses: [failed("terminated"), done], policy },
    { responses: [failed("terminated")], policy },
    { responses: [failed("invalid api key")], policy },
    { responses: [failed("terminated"), failed("invalid api key")], policy },
    { responses: [failed("terminated")], policy: { ...policy, enabled: false } },
    { responses: [failed("terminated")] },
    { responses: [empty] },
    { responses: [empty, done], policy },
    { responses: [failed("429")], policy },
    { responses: [{ ...failed("429"), until: 1_001_000 }, done], policy },
    { responses: [{ ...failed("429"), until: 1_100_000 }], policy },
    { responses: [failed("terminated", { providerRetry: { retryAfterMs: 90_000 } })], policy },
    { responses: [failed("terminated"), failed("x", { stopReason: "aborted" })], policy },
    { responses: [failed("terminated")], policy, abortAt: 1_000_050 },
    { responses: [failed("terminated")], policy, abortAt: 1_000_000 },
  ].map((item) => ({ op: "retry", ...item }));
  await same(cases, (item) => virtualTime(1_000_000, item.abortAt, async (signal, now) => {
    if (item.abortAt <= now()) {
      const controller = new AbortController();
      controller.abort();
      signal = controller.signal;
    }
    const events = [];
    let calls = 0;
    const result = await retry.retryAssistantCall(async () => {
      const call = Math.min(calls++, item.responses.length - 1);
      const message = { ...structuredClone(item.responses[call].message), call };
      if (item.responses[call].until) setSharedProviderCooldown(message, item.responses[call].until);
      return message;
    }, item.policy, signal, {
      onRetryScheduled: (...args) => events.push(["scheduled", ...args]),
      onRetryAttemptStart: () => events.push(["start"]),
      onRetryFinished: (success, attempt, error) => events.push(["finished", success, attempt, error ?? null]),
    });
    return { result, calls, events, now: now() };
  }));
});

test("provider backoff and retry advice", async () => {
  const now = Date.parse("Sun, 06 Nov 1994 08:49:00 GMT");
  const cases = [];
  for (const headers of [
    {}, { "retry-after-ms": "1500" }, { "retry-after-ms": " 2.5 " }, { "retry-after-ms": "-1", "retry-after": "2" }, { "retry-after": "90" },
    { "Retry-After": "1.5" }, { "retry-after": "1." }, { "retry-after": "1e3" }, { "retry-after": "Sun, 06 Nov 1994 08:49:37 GMT" },
    { "retry-after": "Sun, 06 Nov 1994 08:48:00 GMT" }, { "retry-after": "soon" },
    // The other two HTTP date shapes, a padded value, and dates that are not HTTP dates.
    { "retry-after": " Sun, 06 Nov 1994 08:49:37 GMT " }, { "retry-after": "Sunday, 06-Nov-94 08:49:37 GMT" }, { "retry-after": "Sun Nov  6 08:49:37 1994" },
    { "retry-after": "Nov 6" }, { "retry-after": "1994-11-06T08:49:37Z" }, { "x-should-retry": "true" }, { "x-should-retry": "false" }, { "x-should-retry": "maybe" },
  ]) {
    for (const status of [undefined, 200, 400, 408, 409, 429, 500, 700]) {
      for (const [index, maxDelay] of [[0, undefined], [3, 0], [9, 5000]]) cases.push({ op: "transport", headers, status, index, maxDelay, now });
    }
  }
  await same(cases, (item) => virtualTime(item.now, undefined, async (_signal, _now, waits) => {
    // A dated `retry-after` is read against one instant on both sides.
    Date.now = () => item.now;
    const headers = new Headers(item.headers);
    const advice = { role: "assistant" };
    captureProviderRetryAdvice(advice, { status: item.status, headers });
    const failure = Object.assign(new Error("boom"), { status: item.status, headers });
    let calls = 0;
    let refused;
    try {
      // Fails until the retry at `index` has been waited for.
      await retryProviderRequest(async () => { if (calls++ <= item.index) throw failure; }, { maxRetries: item.index + 1, maxRetryDelayMs: item.maxDelay });
    } catch (error) {
      if (error !== failure) refused = error.message;
    }
    const retried = calls > 1 || refused !== undefined;
    return { retryAfter: readRetryAfterMs(headers, item.now) ?? null, advice, retried, wait: retried ? refused ?? waits.at(-1) : null };
  }));
});

// Compaction fixtures: a linear session, root first.
function session(parts) {
  let parent = null;
  return parts.map((part, i) => {
    const id = `e${i}`;
    const timestamp = new Date(Date.UTC(2026, 1, 28, 23, 59, 0) + i * 7001).toISOString();
    const entry = { type: part.role ? "message" : part.type, id, parentId: parent, timestamp, ...(part.role ? { message: { timestamp: Date.parse(timestamp), ...part } } : part) };
    parent = id;
    return entry;
  });
}
const user = (text) => ({ role: "user", content: [{ type: "text", text }] });
const say = (content, extra) => ({ role: "assistant", content, stopReason: "stop", provider: "openai", model: "m", ...extra });
const text = (value) => ({ type: "text", text: value });
const call = (id, name, args) => ({ type: "toolCall", id, name, arguments: args });
const result = (toolCallId, value) => ({ role: "toolResult", toolCallId, toolName: "read", isError: false, content: [text(value)] });
const filler = "αβ😀 line of work\n".repeat(120);

const work = [
  user("Fix the parser. " + filler),
  say([{ type: "thinking", thinking: filler }, text("Reading."), call("c1", "read", { path: "src/b.js", 10: 1.0, 2: 1e21, n: 1e-7, deep: { z: [0.5, null, "\u2028\u0001"] } }), call("c2", "write", { path: "src/￿.js" })], { stopReason: "toolUse", usage: usage(500, 100) }),
  { type: "custom", customType: "tool-start-v1", data: { toolCallId: "c1" } },
  result("c1", "x".repeat(1999) + "😀 tail".repeat(40)),
  { type: "model_change", provider: "p", modelId: "m" },
  say([call("c3", "edit", { path: "src/a.js" }), call("c4", "read", { path: "src/a.js" }), call("c5", "read", { path: "src/😀.js" })], { stopReason: "toolUse" }),
  result("c4", "ok"),
  { type: "custom_message", customType: "note", content: "remember this", display: true, details: { a: 1 } },
  { type: "custom_message", customType: "hidden", content: "no", display: false, excludeFromContext: true },
  { role: "bashExecution", command: "make", output: "bad", exitCode: 2, truncated: true, fullOutputPath: "/tmp/x.log" },
  { role: "bashExecution", command: "sleep", output: "", cancelled: true },
  { role: "bashExecution", command: "secret", output: "s", excludeFromContext: true },
  { type: "branch_summary", fromId: "e1", summary: "tried another way", details: { readFiles: ["old.md"], modifiedFiles: ["src/b.js"] } },
  { role: "user", content: null },
  user("Now the tests. " + filler),
  say([text(filler)], { usage: usage(4000, 900, 100) }),
  user("Short follow-up"),
  say([call("c9", "read", { path: "z" })], { stopReason: "toolUse", usage: { ...usage(0, 0), totalTokens: -1 } }),
  result("c9", filler),
  say([text("Done.")], { usage: usage(6000, 50) }),
];

const reply = (value, extra) => ({ role: "assistant", content: [text(value)], stopReason: "stop", usage: { ...usage(100, 20), reasoning: 3, cost: { input: 0.1, output: 0.2, cacheRead: 0, cacheWrite: 0, total: 0.3 } }, ...extra });
const model = { provider: "openai", id: "m", maxTokens: 4000, contextWindow: 20_000, reasoning: true };

const longLog = "x".repeat(1399) + "😀" + "middle".repeat(2000) + "🚀" + "y".repeat(555) + "FAIL";
test("summary retains the final status without breaking either UTF-16 boundary", () => {
  const message = result("log", longLog);
  const output = utils.serializeConversation([message]).slice("[Tool result]: ".length);
  assert.ok(output.length <= 2000 && output.isWellFormed());
  assert.equal(output, "x".repeat(1399) + "\n[… 12004 UTF-16 units omitted …]\n" + "y".repeat(555) + "FAIL");
  assert.equal(message.content[0].text, longLog);
  const exact = "x".repeat(2000);
  assert.equal(utils.serializeConversation([result("short", exact)]), "[Tool result]: " + exact);
  assert.match(utils.serializeConversation([result("over", exact + "!")]), /41 UTF-16 units omitted …\]\nx{559}!$/);
});

test("compaction", async () => {
  const compacted = (details, extra) => session([...work.slice(0, 12), { type: "compaction", summary: "## Goal\nparser", firstKeptEntryId: "e5", tokensBefore: 9000, details, ...extra }, ...work.slice(12)]);
  const histories = [
    session(work),
    compacted({ readFiles: ["kept.md"], modifiedFiles: ["kept.js"] }),
    compacted({ readFiles: ["hook.md"] }, { fromHook: true }),
    compacted(undefined, { firstKeptEntryId: "gone" }),
    session([...work, { type: "compaction", summary: "s", firstKeptEntryId: "e3", tokensBefore: 1 }]),
    session([user(filler.repeat(3)), say([text(filler)]), say([text(filler)]), say([text("end")])]),
    session(work.slice(0, 1)),
    session([]),
    // A crash left calls without results.
    session(work.slice(0, 3)),
    session([user("Run tests"), say([call("log", "read", { path: "test.log" })]), result("log", longLog)]),
    // The cut falls on the start of a turn.
    session([user(filler), say([text(filler)]), user(filler), say([text("end")])]),
  ];
  const cases = [];
  for (const entries of histories) {
    for (const keepRecentTokens of [0, 1, 300, 900, 2500, 100_000]) {
      cases.push({ entries, settings: { keepRecentTokens }, window: 20_000, responses: [reply("history"), reply("prefix")] });
    }
    cases.push({ entries, settings: { enabled: false }, window: null, instructions: "files", thinking: "high", model: { ...model, maxTokens: 0 }, responses: [reply("history"), reply("prefix")] });
  }
  for (const bad of [reply("", {}), reply("cut", { stopReason: "length" }), reply("x", { stopReason: "error", errorMessage: "boom" }), reply("x", { stopReason: "aborted" }),
    reply("x", { content: [text("x"), call("c", "read", {})] })]) {
    cases.push({ entries: session(work), settings: { keepRecentTokens: 900 }, window: 20_000, responses: [bad, reply("prefix")] });
  }
  for (const provider of ["openrouter", "kimi-coding", "openai-codex"]) {
    const cost = { total: 0.2, input: 0.1, output: 0.1, cacheRead: 0, cacheWrite: 0, source: "provider-reported", byok: true, upstreamInferenceCost: 0.05 };
    cases.push({ entries: histories[5], settings: { keepRecentTokens: 300 }, window: 20_000, model: { ...model, provider }, responses: [reply("history", { usage: { ...usage(1, 1), cost, summaryReceiptIds: ["a"] } }), reply("prefix", { usage: { ...usage(1, 1), summaryReceiptIds: ["b"] } })] });
  }
  for (const item of cases) Object.assign(item, { op: "compaction", model: item.model ?? model });

  const reached = new Set();
  await same(cases, async (item) => {
    const settings = { ...compaction.DEFAULT_COMPACTION_SETTINGS, ...item.settings };
    const { messages } = buildSessionContext(item.entries);
    const estimate = compaction.estimateContextTokens(messages);
    const out = {
      messages,
      estimates: messages.map(compaction.estimateTokens),
      estimate,
      shouldCompact: compaction.shouldCompact(estimate.tokens, item.window ?? 0, settings),
      lastUsage: compaction.getLastAssistantUsage(item.entries) ?? null,
      cut: compaction.findCutPoint(item.entries, 0, item.entries.length, settings.keepRecentTokens),
      llm: convertToLlm(messages),
      serialized: utils.serializeConversation(convertToLlm(messages)),
    };
    const preparation = compaction.prepareCompaction(item.entries, settings, item.window ?? undefined);
    if (!preparation) return { ...out, preparation: null };
    const lists = utils.computeFileLists(preparation.fileOps);
    out.preparation = {
      firstKeptEntryId: preparation.firstKeptEntryId,
      messagesToSummarize: preparation.messagesToSummarize,
      turnPrefixMessages: preparation.turnPrefixMessages,
      isSplitTurn: preparation.isSplitTurn,
      tokensBefore: preparation.tokensBefore,
      previousSummary: preparation.previousSummary ?? null,
      fileLists: [lists.readFiles, lists.modifiedFiles],
      settings: [preparation.settings.reserveTokens, preparation.settings.keepRecentTokens],
    };
    out.requests = [];
    const responses = [...item.responses];
    try {
      out.result = await compaction.compact(preparation, item.model, undefined, undefined, item.instructions, undefined, item.thinking, async (_model, context, options) => {
        out.requests.push({ system: context.systemPrompt, prompt: context.messages[0].content[0].text, maxTokens: options.maxTokens, reasoning: options.reasoning ?? null });
        return responses.shift();
      });
      const { summary, firstKeptEntryId, tokensBefore, details, usage: used } = out.result;
      out.entry = { type: "compaction", id: "new", parentId: "leaf", timestamp: "t", summary, firstKeptEntryId, tokensBefore, details, usage: used, fromHook: false };
    } catch (error) {
      out.error = error.message;
    }
    reached.add(out.error ? "failed" : preparation.isSplitTurn ? "split" : "whole");
    if (preparation.previousSummary) reached.add("update");
    if (out.result?.usage?.costDetails) reached.add("combined usage");
    return out;
  });
  assert.deepStrictEqual([...reached].sort(), ["combined usage", "failed", "split", "update", "whole"]);
});

test("branch summaries", async () => {
  // The JavaScript branch walk throws on a message without content, so it gets an empty one.
  const entries = session(work.map((part) => (part.content === null ? { ...part, content: [] } : part)));
  entries.push({ type: "message", id: "side", parentId: "e3", timestamp: entries[3].timestamp, message: user("other") });
  const cases = [];
  for (const budget of [0, 200, 900, 5000]) cases.push({ oldLeaf: "e19", target: "side", budget, reserve: model.contextWindow - budget, responses: [reply("branch")] });
  cases.push({ oldLeaf: "e19", target: "e19", responses: [reply("branch")] });
  cases.push({ oldLeaf: null, target: "side", responses: [] });
  cases.push({ oldLeaf: "side", target: "e19", instructions: "only this", replace: true, responses: [reply("branch")] });
  cases.push({ oldLeaf: "e19", target: "e0", instructions: "also this", responses: [reply("x", { stopReason: "aborted" })] });
  cases.push({ oldLeaf: "e19", target: "e0", responses: [reply("x", { stopReason: "error", errorMessage: "boom" })] });
  for (const item of cases) Object.assign(item, { op: "branch", entries, model });
  await same(cases, async (item) => {
    const byId = new Map(item.entries.map((entry) => [entry.id, entry]));
    const manager = {
      getEntry: (id) => byId.get(id),
      getBranch: (id) => {
        const out = [];
        for (let entry = byId.get(id); entry; entry = byId.get(entry.parentId)) out.unshift(entry);
        return out;
      },
    };
    const collected = branch.collectEntriesForBranchSummary(manager, item.oldLeaf, item.target);
    const prepared = branch.prepareBranchEntries(collected.entries, item.budget ?? 0);
    const lists = utils.computeFileLists(prepared.fileOps);
    const requests = [];
    const outcome = await branch.generateBranchSummary(collected.entries, {
      model: item.model, customInstructions: item.instructions, replaceInstructions: item.replace, reserveTokens: item.reserve,
      streamFn: async (_model, context, options) => {
        requests.push({ system: context.systemPrompt, prompt: context.messages[0].content[0].text, maxTokens: options.maxTokens, reasoning: null });
        return item.responses[0];
      },
    });
    return {
      ids: collected.entries.map((entry) => entry.id),
      ancestor: collected.commonAncestorId,
      messages: prepared.messages,
      totalTokens: prepared.totalTokens,
      fileLists: [lists.readFiles, lists.modifiedFiles],
      requests,
      outcome,
    };
  });
});
