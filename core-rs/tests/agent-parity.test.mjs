// The Rust crate yp-agent against core/agent on the same scripted model replies and tools:
// the event sequence, every request and the final transcript must match.
// Needs `cargo build --example agent-run -p yp-agent` and an installed root node_modules.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { Agent } from "../../core/agent/src/agent.js";
import { AgentToolError } from "../../core/agent/src/harness/types.js";
import { createAssistantMessageEventStream } from "../../core/ai/src/utils/event-stream.js";
import { validateToolArguments } from "../../core/ai/src/utils/validation.js";

const require = createRequire(new URL("../../core/ai/src/utils/validation.js", import.meta.url));
const { Type } = await import(pathToFileURL(require.resolve("typebox")).href);
const binary = fileURLToPath(new URL(`../target/debug/examples/agent-run${process.platform === "win32" ? ".exe" : ""}`, import.meta.url));

function rust(input) {
	assert.ok(existsSync(binary), `build it first: cargo build --example agent-run -p yp-agent (${binary})`);
	const run = spawnSync(binary, [], { input: JSON.stringify(input), encoding: "utf8", timeout: 30_000 });
	assert.equal(run.status, 0, run.stderr || String(run.error));
	return JSON.parse(run.stdout);
}

const plain = (value) => JSON.parse(JSON.stringify(value));
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// Clock values the two runs cannot share.
const settle = (value) => JSON.parse(JSON.stringify(value, (key, item) => (key === "timestamp" ? undefined : item)));

/** The schema as the TypeBox constructors would have built it. */
function typebox(schema) {
	const { type, properties, required = [], items, ...rest } = schema;
	if (schema.anyOf) return Type.Union(schema.anyOf.map(typebox));
	if ("const" in schema) return Type.Literal(schema.const);
	if (type === "object") {
		const fields = Object.entries(properties ?? {}).map(([key, sub]) => [key, required.includes(key) ? typebox(sub) : Type.Optional(typebox(sub))]);
		return Type.Object(Object.fromEntries(fields), rest);
	}
	if (type === "array") return Type.Array(typebox(items), rest);
	return { string: Type.String, number: Type.Number, integer: Type.Integer, boolean: Type.Boolean, null: Type.Null }[type](rest);
}

const parameters = (tool) => (tool.typebox ? typebox(tool.parameters) : tool.parameters);

function scriptedStream(replies, requests) {
	return (model, context, options) => {
		requests.push(plain({ model: model.id, reasoning: options.reasoning ?? null, systemPrompt: context.systemPrompt, messages: context.messages }));
		const reply = replies.shift();
		if (reply.throw) throw new Error(reply.throw);
		const stream = createAssistantMessageEventStream();
		const { content } = reply.message;
		const partial = (count) => ({ ...reply.message, content: content.slice(0, count), stopReason: "pending" });
		void (async () => {
			stream.push({ type: "start", partial: partial(0) });
			for (let index = 0; index < content.length; index++) {
				await pause(5);
				stream.push({ type: "text_delta", contentIndex: index, delta: "d", partial: partial(index + 1) });
			}
			await pause(5);
			if (reply.hang) return;
			const message = structuredClone(reply.message);
			if (reply.unfinished) stream.end({ ...message, stopReason: "pending" });
			else stream.push({ type: "done", reason: message.stopReason, message });
		})();
		return stream;
	};
}

function scriptedTool(tool) {
	const script = tool.script ?? {};
	return {
		name: tool.name, label: tool.name, description: "", parameters: parameters(tool),
		...(tool.sequential ? { executionMode: "sequential" } : {}),
		async execute(_id, args, signal, onUpdate) {
			for (const update of script.updates ?? []) onUpdate(update);
			if (script.waitForAbort && !signal.aborted) await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
			await pause(script.delayMs ?? 10);
			if (script.fail) throw new AgentToolError(script.fail.message, script.fail.details);
			return structuredClone(script.result ?? { content: [{ type: "text", text: "ok" }], details: { args } });
		},
	};
}

async function javascript(input) {
	const requests = [], events = [], refused = [];
	const replies = structuredClone(input.replies);
	const agent = new Agent({
		initialState: { systemPrompt: "system", model: input.model, messages: structuredClone(input.messages ?? []), tools: (input.tools ?? []).map(scriptedTool) },
		streamFn: scriptedStream(replies, requests),
		steeringMode: input.steeringMode, followUpMode: input.followUpMode, toolExecution: input.toolExecution,
		beforeToolCall: async ({ toolCall, args }) => {
			const rule = input.before?.[toolCall.name];
			if (!rule) return undefined;
			if (rule.throw) throw new Error(rule.throw);
			if (rule.setArgs) {
				for (const key of Object.keys(args)) delete args[key];
				Object.assign(args, rule.setArgs);
			}
			return rule;
		},
		afterToolCall: async ({ toolCall }) => {
			const rule = input.after?.[toolCall.name];
			if (rule?.throw) throw new Error(rule.throw);
			return rule;
		},
		shouldStopAfterTurn: () => input.stopAfterTurn === true,
		prepareNextTurnWithContext: () => input.nextTurn,
		canDeliverMessage: (message) => message.undeliverable !== true,
	});
	const act = (action) => {
		const message = structuredClone(action.message);
		if (action.do === "abort") agent.abort();
		if (action.do === "steer") agent.steer(message, action.interrupt === undefined ? {} : { interrupt: action.interrupt });
		if (action.do === "followUp") agent.followUp(message);
		if (action.do === "append") agent.appendMessage(message);
		if (action.do === "clear") agent.clearSteeringQueue();
	};
	agent.subscribe((event) => {
		events.push(plain(event));
		const nth = events.filter((seen) => seen.type === event.type).length;
		for (const action of input.actions ?? []) {
			if (action.on !== event.type || (action.nth ?? 1) !== nth) continue;
			if (action.throw) throw new Error(action.throw);
			act(action);
		}
	});
	for (const run of input.runs) {
		for (const action of run.before ?? []) act(action);
		try {
			if (run.continue) await agent.continue();
			else await agent.prompt(structuredClone(run.prompts));
		} catch (error) {
			refused.push(error.message);
		}
	}
	return plain({ events, requests, messages: agent.state.messages, errorMessage: agent.state.errorMessage ?? null, refused });
}

const model = { id: "m1", api: "fake", provider: "test" };
const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const reply = (content, stopReason = "stop", extra = {}) => ({ message: { role: "assistant", content, stopReason, api: "fake", provider: "test", model: "m1", usage, timestamp: 1, ...extra } });
const text = (value) => ({ type: "text", text: value });
const call = (id, name, args = {}) => ({ type: "toolCall", id, name, arguments: args });
const uses = (...calls) => reply(calls, "toolUse");
const done = reply([text("done")]);
const user = (value, extra = {}) => ({ role: "user", content: [text(value)], timestamp: 1, ...extra });
const note = (value) => ({ role: "custom", content: value, timestamp: 1 });
const tool = (name, script, extra = {}) => ({ name, parameters: { type: "object", properties: { n: { type: "number" } } }, script, ...extra });
const tools = [tool("slow", { delayMs: 60 }), tool("fast", { delayMs: 5, updates: [{ content: [text("half")] }] }), tool("alone", { delayMs: 5 }, { sequential: true })];
const prompts = [user("go")];
const base = { model, tools, runs: [{ prompts }] };

const scenarios = {
	"text answer": { replies: [done] },
	"parallel tools finish out of order": { replies: [uses(call("a", "slow"), call("b", "fast", { n: "2" })), done] },
	"a sequential tool is a barrier": { replies: [uses(call("a", "slow"), call("b", "alone"), call("c", "fast")), done] },
	"sequential execution": { toolExecution: "sequential", replies: [uses(call("a", "slow"), call("b", "fast")), done] },
	"unknown tool and bad arguments": { replies: [uses(call("a", "nope"), call("b", "fast", { n: "x" })), done] },
	"failing and terminating tools": {
		tools: [tool("bad", { fail: { message: "boom", details: { code: 2 } } }), tool("bare", { fail: { message: "plain" } }), tool("stop", { result: { content: [], terminate: true, addedToolNames: ["x"] } })],
		replies: [uses(call("a", "bad"), call("b", "bare")), uses(call("c", "stop"))],
	},
	"hooks block, change and fail": {
		before: { slow: { block: true, reason: "no" }, fast: { setArgs: { n: 9 } }, alone: { throw: "hook broke" } },
		after: { fast: { content: [text("rewritten")], isError: true } },
		replies: [uses(call("a", "slow"), call("b", "fast", { n: 1 }), call("c", "alone")), done],
	},
	"a blocking hook may end the run": { before: { fast: { block: true, terminate: true } }, replies: [uses(call("a", "fast"))] },
	"the after hook failing": { after: { fast: { throw: "after broke" } }, replies: [uses(call("a", "fast")), done] },
	"length stop runs nothing": { replies: [reply([call("a", "fast")], "length"), done] },
	"error stop reason": { replies: [reply([text("partial")], "error", { errorMessage: "overloaded" })] },
	"the stream throws": { replies: [{ throw: "no route" }] },
	"the stream ends unfinished": { replies: [{ ...reply([text("a")]), unfinished: true }] },
	"abort during the stream": { replies: [{ ...reply([text("a"), call("a", "fast")]), hang: true }], actions: [{ on: "message_update", nth: 2, do: "abort" }] },
	"abort before the request": { replies: [done], actions: [{ on: "agent_start", do: "abort" }] },
	"abort during parallel tools": {
		// Windows timers step in ~15 ms: the finishing order needs a wider gap than that.
		tools: [tool("wait", { waitForAbort: true, delayMs: 100 }), tool("fast", { delayMs: 5 })],
		replies: [uses(call("a", "wait"), call("b", "fast"))],
		actions: [{ on: "tool_run_begin", nth: 2, do: "abort" }],
	},
	"abort during sequential tools skips the rest": {
		toolExecution: "sequential", replies: [uses(call("a", "slow"), call("b", "fast"))], actions: [{ on: "tool_run_begin", do: "abort" }],
	},
	"steering defers calls not yet started": {
		toolExecution: "sequential", replies: [uses(call("a", "slow"), call("b", "fast")), done], actions: [{ on: "tool_run_begin", do: "steer", message: user("wait") }],
	},
	"quiet steering waits for the turn to end": {
		replies: [uses(call("a", "fast")), done], actions: [{ on: "tool_run_begin", do: "steer", message: note("fyi"), interrupt: false }],
	},
	"steering one at a time": { replies: [done, done], runs: [{ before: [{ do: "steer", message: user("one") }, { do: "steer", message: user("two") }], prompts }] },
	"steering all at once": { steeringMode: "all", replies: [done], runs: [{ before: [{ do: "steer", message: user("one") }, { do: "steer", message: user("two") }], prompts }] },
	"follow-ups run after the answer": {
		replies: [done, done, done], runs: [{ before: [{ do: "followUp", message: user("then") }, { do: "followUp", message: user("last") }], prompts }],
	},
	"steering replaces a staged follow-up": {
		replies: [done, done, done], runs: [{ before: [{ do: "followUp", message: user("later") }], prompts }],
		actions: [{ on: "turn_start", nth: 2, do: "steer", message: user("now") }],
	},
	"a cleared selection is not delivered": {
		replies: [uses(call("a", "fast")), done], actions: [{ on: "turn_end", do: "steer", message: user("x"), interrupt: false }, { on: "turn_start", nth: 2, do: "clear" }],
	},
	"undeliverable messages are skipped": {
		replies: [done], runs: [{ before: [{ do: "steer", message: user("no", { undeliverable: true }) }], prompts }],
	},
	"an appended message reaches the next request": {
		replies: [uses(call("a", "fast")), done], actions: [{ on: "tool_run_begin", do: "append", message: note("added") }, { on: "tool_run_begin", do: "append", message: user("seen") }],
	},
	"continue": { messages: [user("old")], replies: [done], runs: [{ continue: true }] },
	"continue from an answer": {
		replies: [done, done], runs: [{ prompts }, { continue: true }, { before: [{ do: "steer", message: user("more") }], continue: true }],
	},
	"stop after a turn": { stopAfterTurn: true, replies: [uses(call("a", "fast"))] },
	"next turn changes model and thinking": { nextTurn: { model: { ...model, id: "m2" }, thinkingLevel: "high" }, replies: [uses(call("a", "fast")), done] },
	"a failing listener ends the run": { replies: [done], actions: [{ on: "turn_end", throw: "listener broke" }] },
};

for (const [name, scenario] of Object.entries(scenarios)) {
	test(name, async () => {
		const input = { ...base, ...scenario };
		assert.deepStrictEqual(settle(rust(input)), settle(await javascript(input)));
	});
}

const object = (properties, required = [], extra = {}) => ({ type: "object", properties, required, ...extra });
const schema = object({
	n: { type: "number" }, i: { type: "integer", minimum: 1 }, b: { type: "boolean" }, s: { type: "string" },
	list: { type: "array", items: { type: "string" } }, o: object({ q: { type: "string" } }, ["q"]),
	limit: { type: "integer", maximum: 8 }, reason: { type: "string", maxLength: 50 },
}, ["s"]);
const strict = object({
	e: { type: "string", enum: ["a", "b"] }, k: { const: "x" }, u: { anyOf: [{ type: "string" }, { type: "number" }] },
	l: { type: "array", items: { type: "integer" }, minItems: 2, maxItems: 3 }, m: { oneOf: [{ type: "number" }, { type: "integer" }] },
	p: { type: "string", pattern: "^a", minLength: 2 }, x: { type: "number", exclusiveMinimum: 0 }, z: { type: ["integer", "null"] },
}, [], { additionalProperties: false });
const arguments_ = [
	[schema, { s: 5, n: "4.5", i: "3", b: "true", list: "[\"a\"]", o: "{\"q\":1}" }],
	[schema, { s: "x", n: null, b: 0, i: null }],
	[schema, { s: "x", n: null, extra: null }],
	[schema, { s: "x", limit: 20, reason: "y".repeat(80) }],
	[schema, { s: "x", limit: 20, i: 0 }],
	[schema, { n: "x", i: 1.5, b: "yes", list: "q", o: {} }],
	[schema, { s: "é".repeat(500), list: 3 }],
	[schema, "text"],
	[strict, { e: "z", k: "y", u: {}, l: [1.5], m: 1, p: "b", x: 0, z: 1.5, more: 1 }],
	[strict, { u: true, l: [1, "2"], p: "ab", z: "" }],
];

test("argument validation, coercion and repairs", () => {
	for (const converted of [false, true]) {
		const cases = arguments_.filter(([parameters]) => !converted || parameters === schema).map(([parameters, args]) => ({ tool: { name: "t", parameters, typebox: converted }, args }));
		const expected = cases.map(({ tool, args }) => {
			try {
				return { args: validateToolArguments({ name: "t", parameters: parameters(tool) }, { name: "t", arguments: args }) };
			} catch (error) {
				return { error: error.message };
			}
		});
		const actual = rust({ validate: cases });
		for (const [index, want] of expected.entries()) assert.deepStrictEqual(actual[index], plain(want), `typebox=${converted} ${JSON.stringify(cases[index].args)}`);
	}
});

test("a malformed JSON argument is explained", () => {
	const [result] = rust({ validate: [{ tool: { name: "t", parameters: schema }, args: { s: "x", list: "[\"a\"" } }] });
	// The parenthesised parser message is the engine's own and differs.
	assert.match(result.error, /Argument "list" was sent as a string that is not valid JSON \(.+\)\. Send it as a real array value/);
});
