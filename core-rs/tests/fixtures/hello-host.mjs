// A stand-in extension host for the core's start-up and shutdown: logs what it is sent to the
// file named by HELLO_HOST_LOG (one JSON line each, requests and notices alike) and answers
// hello and shutdown, and `emit` with what a script says.
// HELLO_HOST_MODE: "silent" never answers hello; "refuse" answers hello with an error.
// HELLO_HOST_SCRIPT: a JSON file `{ "<event type>": { "when"?: {field: value}, "answer": {...}, "exit"?: true } }`;
// an event of that type (whose fields equal `when`) is answered with `answer`, or the host exits
// without answering. Any other event is answered with `{}`.
// `$hello` merges into the hello answer (extension tools). `$system_prompt`, `$before_agent_start`,
// `$tool_prepare` and `$tool_execute` script those requests: `answer`, `updates` (partial results sent as
// `tool_update` notices before the answer), `echoArgs` (a tool answers with the arguments it got), `exit`.
// `$input` scripts the `input` request: `answer` (default: continue with the same text), `exit`.
// `$send` makes the host send requests of its own: `{ "<event type or 'input'>": [{ "m": "append_entry", "p": {...} }] }`;
// when that event (or an input) arrives, the requests go out one by one, each answer is logged as
// `{ t: "res", m, ok, v|e }`, and only then is the event answered.
import { appendFileSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";

const log = (frame) => process.env.HELLO_HOST_LOG && appendFileSync(process.env.HELLO_HOST_LOG, `${JSON.stringify(frame)}\n`);
const script = process.env.HELLO_HOST_SCRIPT ? JSON.parse(readFileSync(process.env.HELLO_HOST_SCRIPT, "utf8")) : {};
const send = (frame) => process.stdout.write(`${JSON.stringify(frame)}\n`);
let nextId = 0;
const waiting = new Map();
const ask = (m, p) =>
	new Promise((done) => {
		const id = --nextId;
		waiting.set(id, { m, done });
		send({ t: "req", id, m, p });
	});
/** Sends the requests the script attaches to `trigger`, and waits for each answer. */
async function sendScripted(trigger) {
	for (const { m, p } of script.$send?.[trigger] ?? []) await ask(m, p);
}

createInterface({ input: process.stdin }).on("line", async (line) => {
	const frame = JSON.parse(line);
	if (frame.t === "res") {
		const pending = waiting.get(frame.id);
		waiting.delete(frame.id);
		log({ t: "res", m: pending?.m, ok: frame.ok, ...(frame.ok ? { v: frame.v } : { e: frame.e }) });
		return pending?.done();
	}
	if (frame.t === "note") return log({ t: "note", m: frame.m, p: frame.p });
	if (frame.t !== "req") return;
	log({ t: "req", m: frame.m, p: frame.p });
	if (frame.m === "hello") {
		if (process.env.HELLO_HOST_MODE === "silent") return;
		if (process.env.HELLO_HOST_MODE === "refuse") return send({ t: "res", id: frame.id, ok: false, e: "no extension may load" });
		return send({ t: "res", id: frame.id, ok: true, v: { tools: [], commands: [], providers: [], flags: [], errors: [], ...script.$hello } });
	}
	if (frame.m === "emit") {
		const event = frame.p.event;
		await sendScripted(event.type);
		const rule = script[event.type];
		if (!rule || !Object.entries(rule.when ?? {}).every(([key, value]) => event[key] === value)) return send({ t: "res", id: frame.id, ok: true, v: {} });
		if (rule.exit) process.exit(0);
		return send({ t: "res", id: frame.id, ok: true, v: rule.answer ?? {} });
	}
	if (frame.m === "input") {
		await sendScripted("input");
		if (script.$input?.exit) process.exit(0);
		return send({ t: "res", id: frame.id, ok: true, v: script.$input?.answer ?? { action: "continue", text: frame.p.text } });
	}
	if (["system_prompt", "before_agent_start", "tool_prepare", "tool_execute"].includes(frame.m)) {
		const rule = script[`$${frame.m}`] ?? {};
		if (rule.exit) process.exit(0);
		for (const partial of rule.updates ?? []) send({ t: "note", m: "tool_update", p: { toolCallId: frame.p.toolCallId, partial } });
		const defaults = {
			system_prompt: { systemPrompt: `HOST PROMPT tools=${frame.p.tools?.join(",")}` },
			before_agent_start: {},
			tool_prepare: frame.p.args,
			tool_execute: rule.echoArgs ? { content: [{ type: "text", text: JSON.stringify(frame.p.args) }] } : { content: [{ type: "text", text: "executed" }] },
		};
		return send({ t: "res", id: frame.id, ok: true, v: rule.answer ?? defaults[frame.m] });
	}
	if (frame.m === "shutdown") {
		send({ t: "res", id: frame.id, ok: true, v: {} });
		setImmediate(() => process.exit(0));
		return;
	}
	send({ t: "res", id: frame.id, ok: false, e: `unknown method ${frame.m}` });
});
