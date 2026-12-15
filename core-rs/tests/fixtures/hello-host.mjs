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
// `$tool_execute.meet: N` holds each `tool_execute` answer until N are waiting at once, then answers all with "met";
// a call still alone after 1.5 s is answered "alone", so overlapping tool calls can be told from serial ones.
// `$input` scripts the `input` request: `answer` (default: continue with the same text), `exit`.
// `$models` (`answer`, or `answers`: a list for the first, second ... request, the last serving any later one; an entry
// `{ never: true }` leaves its request unanswered, `{ late: { after: N, answer } }` holds its answer until a beat after the Nth request is answered), `$auth` (`answer`)
// and `$stream` script the model requests; without them `models` lists the models of the agent directory's models.json (all
// with credentials) and `auth` answers with that provider's `apiKey`.
// `$auths` is a list of auth answers for the first, second ... request (the last serves any later request).
// `$stream` is `{ events: [...], answer }`, or a list of them for the first, second ... request: each event goes out as a
// `stream_event` notice for the request, then the answer (the last entry serves any later request); `hang` leaves the request unanswered.
// `$send` makes the host send requests of its own: `{ "<event type or 'input'>": [{ "m": "append_entry", "p": {...} }] }`;
// when that event (or an input) arrives, the requests go out one by one, each answer is logged as
// `{ t: "res", m, ok, v|e }`, and only then is the event answered.
// An entry `{ "n": "<method>", "p": {...} }` sends a notice instead and does not wait; `once` entries go out one time.
// `$commands` is the answer to the `commands` request (default `{ "commands": [] }`).
// `$handlers` is `{ answer }` for the `handlers` request (default `{ "has": true }`).
import { appendFileSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";

const log = (frame) => process.env.HELLO_HOST_LOG && appendFileSync(process.env.HELLO_HOST_LOG, `${JSON.stringify(frame)}\n`);
const script = process.env.HELLO_HOST_SCRIPT ? JSON.parse(readFileSync(process.env.HELLO_HOST_SCRIPT, "utf8")) : {};
const send = (frame) => process.stdout.write(`${JSON.stringify(frame)}\n`);
let agentDir = "";
const catalog = () => {
	let providers = {};
	try {
		providers = JSON.parse(readFileSync(`${agentDir}/models.json`, "utf8")).providers ?? {};
	} catch {}
	return Object.entries(providers).flatMap(([provider, config]) =>
		(config.models ?? []).map((entry) => ({
			name: entry.id, api: config.api, provider, baseUrl: config.baseUrl, reasoning: false, input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 16384, ...entry,
		})),
	);
};
let nextId = 0;
let streamed = 0;
let authenticated = 0;
let listed = 0;
const held = [];
const meeting = [];
const waiting = new Map();
const ask = (m, p) =>
	new Promise((done) => {
		const id = --nextId;
		waiting.set(id, { m, done });
		send({ t: "req", id, m, p });
	});
/** Sends the requests the script attaches to `trigger`, and waits for each answer. */
async function sendScripted(trigger) {
	for (const entry of script.$send?.[trigger] ?? []) {
		const { m, n, p, once } = entry;
		if (entry.sent) continue;
		entry.sent = once === true;
		if (n) send({ t: "note", m: n, p });
		else await ask(m, p);
	}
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
	log({ t: "req", m: frame.m, p: frame.p, ...(frame.m === "stream" && { id: frame.id }) });
	if (frame.m === "hello") {
		agentDir = frame.p.agentDir;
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
	if (frame.m === "tool_execute" && script.$tool_execute?.meet) {
		meeting.push(frame.id);
		const release = (text) => {
			for (const id of meeting.splice(0)) send({ t: "res", id, ok: true, v: { content: [{ type: "text", text }] } });
		};
		if (meeting.length >= script.$tool_execute.meet) return release("met");
		setTimeout(() => meeting.length && release("alone"), 1500);
		return;
	}
	if (["system_prompt", "before_agent_start", "tool_prepare", "tool_execute"].includes(frame.m)) {
		if (frame.m === "system_prompt" && frame.p.reason === "tools") await sendScripted("rebuild");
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
	if (frame.m === "commands") return send({ t: "res", id: frame.id, ok: true, v: script.$commands ?? { commands: [] } });
	if (frame.m === "handlers") return send({ t: "res", id: frame.id, ok: true, v: script.$handlers?.answer ?? { has: true } });
	if (frame.m === "models") {
		const models = catalog();
		const available = models.map((model) => ({ provider: model.provider, id: model.id }));
		const answers = script.$models?.answers;
		const scripted = answers && answers[Math.min(listed, answers.length - 1)];
		const ordinal = ++listed;
		if (scripted?.never) return;
		if (scripted?.late) return held.push({ id: frame.id, ...scripted.late });
		send({ t: "res", id: frame.id, ok: true, v: scripted ?? script.$models?.answer ?? { models, available, errors: [] } });
		for (const late of held.filter((entry) => entry.after <= ordinal)) {
			held.splice(held.indexOf(late), 1);
			// A beat later, so the core has taken the newer answer in before this one arrives.
			setTimeout(() => send({ t: "res", id: late.id, ok: true, v: late.answer }), 150);
		}
		return;
	}
	if (frame.m === "auth") {
		const config = JSON.parse(readFileSync(`${agentDir}/models.json`, "utf8")).providers?.[frame.p.provider];
		const answers = script.$auths;
		const scripted = answers && answers[Math.min(authenticated++, answers.length - 1)];
		return send({ t: "res", id: frame.id, ok: true, v: scripted ?? script.$auth?.answer ?? { ok: true, apiKey: config?.apiKey } });
	}
	if (frame.m === "stream") {
		const rules = [].concat(script.$stream ?? {});
		const rule = rules[Math.min(streamed++, rules.length - 1)];
		for (const event of rule.events ?? []) send({ t: "note", m: "stream_event", p: { id: frame.id, event } });
		if (rule.hang) return;
		return send({ t: "res", id: frame.id, ok: true, v: rule.answer });
	}
	if (frame.m === "shutdown") {
		send({ t: "res", id: frame.id, ok: true, v: {} });
		setImmediate(() => process.exit(0));
		return;
	}
	send({ t: "res", id: frame.id, ok: false, e: `unknown method ${frame.m}` });
});
