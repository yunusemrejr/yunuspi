// A stand-in extension host: answers by method name so each test can provoke one behaviour.
import { spawn } from "node:child_process";
import { closeSync } from "node:fs";

let buffer = "";
let sawCarriageReturn = false;
let askedBack = 0;
const waiting = new Map();

const send = (frame, ending = "\n") => process.stdout.write(`${JSON.stringify(frame)}${ending}`);
const answer = (id, v) => send({ t: "res", id, ok: true, v });
const fail = (id, e) => send({ t: "res", id, ok: false, e });

function handle(frame) {
  if (frame.t === "res") {
    waiting.get(frame.id)?.(frame);
    waiting.delete(frame.id);
    return;
  }
  if (frame.t === "note") {
    // The only notice the tests send is the abort of a request that never answers.
    if (frame.m === "abort") send({ t: "note", m: "aborted", p: frame.p });
    return;
  }
  const { id, m, p } = frame;
  switch (m) {
    case "echo":
      return answer(id, p);
    case "fail":
      return fail(id, "refused");
    case "never":
      return;
    case "ask": {
      // A request to the core; its answer becomes ours.
      const hostId = --askedBack;
      waiting.set(hostId, (res) => (res.ok ? answer(id, res.v) : fail(id, res.e)));
      return send({ t: "req", id: hostId, m: "ask_core", p });
    }
    case "burst": {
      // Notices and a request, all before the core could answer anything.
      for (let n = 1; n <= 50; n++) send({ t: "note", m: "tick", p: { n } });
      const hostId = --askedBack;
      waiting.set(hostId, () => answer(id, "done"));
      return send({ t: "req", id: hostId, m: "after_ticks", p: {} });
    }
    case "slow_calls": {
      // Two host calls the core answers out of order.
      let left = 2;
      for (const name of ["first", "second"]) {
        const hostId = --askedBack;
        waiting.set(hostId, (res) => {
          send({ t: "note", m: "answered", p: { name, v: res.v } });
          if (--left === 0) answer(id, "done");
        });
        send({ t: "req", id: hostId, m: "slow_core", p: { name } });
      }
      return;
    }
    case "carriage_return":
      return answer(id, sawCarriageReturn);
    case "crlf":
      return send({ t: "res", id, ok: true, v: "crlf" }, "\r\n");
    case "garbage":
      return process.stdout.write("this is not json\n");
    case "crash":
      return process.exit(3);
    case "last_words":
      // An answer immediately followed by exit: the pipe still holds it.
      answer(id, "bye");
      return process.exit(0);
    case "hold_output": {
      // The grandchild itself answers through the inherited pipe. This proves it
      // owns a working handle before the core asks the parent to exit.
      const ready = JSON.stringify({ t: "res", id, ok: true, v: "holding" });
      const script = "process.stdout.write(process.argv[1] + '\\n'); setTimeout(() => {}, 15000)";
      const child = spawn(process.execPath, ["-e", script, ready], {
        stdio: ["ignore", "inherit", "inherit"],
        detached: true,
      });
      child.once("error", () => fail(id, "grandchild failed to start"));
      child.unref();
      return;
    }
    case "close_output":
      // Shut stdout but stay alive: Node does not let a script end process.stdout.
      closeSync(1);
      return;
    default:
      return fail(id, `unknown method ${m}`);
  }
}

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let at;
  while ((at = buffer.indexOf("\n")) >= 0) {
    let line = buffer.slice(0, at);
    buffer = buffer.slice(at + 1);
    if (line.endsWith("\r")) sawCarriageReturn = true;
    handle(JSON.parse(line));
  }
});
process.stdin.on("end", () => process.exit(0));
