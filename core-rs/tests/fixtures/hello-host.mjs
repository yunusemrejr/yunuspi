// A stand-in extension host for the core's start-up and shutdown: logs what it is sent to the
// file named by HELLO_HOST_LOG (one JSON line each, requests and notices alike) and answers
// hello and shutdown, and `emit` with what a script says.
// HELLO_HOST_MODE: "silent" never answers hello; "refuse" answers hello with an error.
// HELLO_HOST_SCRIPT: a JSON file `{ "<event type>": { "when"?: {field: value}, "answer": {...}, "exit"?: true } }`;
// an event of that type (whose fields equal `when`) is answered with `answer`, or the host exits
// without answering. Any other event is answered with `{}`.
import { appendFileSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";

const log = (frame) => process.env.HELLO_HOST_LOG && appendFileSync(process.env.HELLO_HOST_LOG, `${JSON.stringify(frame)}\n`);
const script = process.env.HELLO_HOST_SCRIPT ? JSON.parse(readFileSync(process.env.HELLO_HOST_SCRIPT, "utf8")) : {};
const send = (frame) => process.stdout.write(`${JSON.stringify(frame)}\n`);

createInterface({ input: process.stdin }).on("line", (line) => {
	const frame = JSON.parse(line);
	if (frame.t === "note") return log({ t: "note", m: frame.m, p: frame.p });
	if (frame.t !== "req") return;
	log({ t: "req", m: frame.m, p: frame.p });
	if (frame.m === "hello") {
		if (process.env.HELLO_HOST_MODE === "silent") return;
		if (process.env.HELLO_HOST_MODE === "refuse") return send({ t: "res", id: frame.id, ok: false, e: "no extension may load" });
		return send({ t: "res", id: frame.id, ok: true, v: { tools: [], commands: [], providers: [], flags: [], errors: [] } });
	}
	if (frame.m === "emit") {
		const event = frame.p.event;
		const rule = script[event.type];
		if (!rule || !Object.entries(rule.when ?? {}).every(([key, value]) => event[key] === value)) return send({ t: "res", id: frame.id, ok: true, v: {} });
		if (rule.exit) process.exit(0);
		return send({ t: "res", id: frame.id, ok: true, v: rule.answer ?? {} });
	}
	if (frame.m === "shutdown") {
		send({ t: "res", id: frame.id, ok: true, v: {} });
		setImmediate(() => process.exit(0));
		return;
	}
	send({ t: "res", id: frame.id, ok: false, e: `unknown method ${frame.m}` });
});
