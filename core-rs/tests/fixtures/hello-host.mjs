// A stand-in extension host for the core's start-up and shutdown: logs what it is sent to the
// file named by HELLO_HOST_LOG (one JSON line each) and answers hello and shutdown.
// HELLO_HOST_MODE: "silent" never answers hello; "refuse" answers hello with an error.
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const log = (frame) => process.env.HELLO_HOST_LOG && appendFileSync(process.env.HELLO_HOST_LOG, `${JSON.stringify(frame)}\n`);
const send = (frame) => process.stdout.write(`${JSON.stringify(frame)}\n`);

createInterface({ input: process.stdin }).on("line", (line) => {
	const frame = JSON.parse(line);
	if (frame.t !== "req") return;
	log({ m: frame.m, p: frame.p });
	if (frame.m === "hello") {
		if (process.env.HELLO_HOST_MODE === "silent") return;
		if (process.env.HELLO_HOST_MODE === "refuse") return send({ t: "res", id: frame.id, ok: false, e: "no extension may load" });
		return send({ t: "res", id: frame.id, ok: true, v: { tools: [], commands: [], providers: [], flags: [], errors: [] } });
	}
	if (frame.m === "shutdown") {
		send({ t: "res", id: frame.id, ok: true, v: {} });
		setImmediate(() => process.exit(0));
		return;
	}
	send({ t: "res", id: frame.id, ok: false, e: `unknown method ${frame.m}` });
});
