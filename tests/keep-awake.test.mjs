// A running turn holds the machine awake through a helper process; the hold outlives the turn by a minute.
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";

const { createKeepAwake, holdCommand, RELEASE_DELAY_MS } = await import(pathToFileURL(path.resolve(import.meta.dirname, "../agent/extensions/keep-awake.ts")));

function rig(platform = "linux", { failWith } = {}) {
	const spawned = [], killed = [], timers = new Map(), unavailable = [];
	let next = 1;
	const deps = {
		platform, pid: 4242,
		spawn(command, args) {
			const listeners = {};
			const process = { kill: (signal) => { killed.push(signal); return true; }, on: (event, fn) => { listeners[event] = fn; }, unref() {}, listeners };
			spawned.push({ command, args, process });
			if (failWith) queueMicrotask(() => listeners.error?.(Object.assign(new Error("spawn"), { code: failWith })));
			return process;
		},
		setTimer: (fn, ms) => { const id = next++; timers.set(id, { fn, ms }); return id; },
		clearTimer: (id) => timers.delete(id),
		unavailable: (reason) => unavailable.push(reason),
	};
	return { hold: createKeepAwake(deps), spawned, killed, timers, unavailable, fire: () => { for (const [id, t] of [...timers]) { timers.delete(id); t.fn(); } } };
}

test("Linux holds the sleep and idle locks for the YunusPi process and nothing else", () => {
	assert.deepEqual(holdCommand("linux", 77), { command: "systemd-inhibit", args: ["--what=sleep:idle", "--mode=block", "--who=YunusPi", "--why=an agent turn is running", "tail", "--pid=77", "-f", "/dev/null"] });
	assert.deepEqual(holdCommand("darwin", 77), { command: "caffeinate", args: ["-i", "-w", "77"] });
	assert.equal(holdCommand("win32", 77), undefined);
});

test("one helper serves a turn; it is ended a minute after the session goes idle", () => {
	const r = rig();
	r.hold.acquire();
	r.hold.acquire();
	assert.equal(r.spawned.length, 1);
	assert.equal(r.hold.active, true);
	r.hold.release();
	assert.deepEqual([r.killed.length, [...r.timers.values()].map((t) => t.ms)], [0, [RELEASE_DELAY_MS]], "not ended yet");
	r.hold.acquire();
	assert.equal(r.timers.size, 0, "the next turn cancels the release");
	assert.equal(r.spawned.length, 1, "and reuses the helper");
	r.hold.release();
	r.fire();
	assert.deepEqual(r.killed, ["SIGTERM"]);
	assert.equal(r.hold.active, false);
	r.hold.acquire();
	assert.equal(r.spawned.length, 2, "a later turn starts a new one");
});

test("ending the session ends the hold at once", () => {
	const r = rig("darwin");
	r.hold.acquire();
	assert.equal(r.spawned[0].command, "caffeinate");
	r.hold.dispose();
	assert.deepEqual(r.killed, ["SIGTERM"]);
});

test("other platforms do nothing", () => {
	const r = rig("win32");
	r.hold.acquire();
	r.hold.release();
	assert.equal(r.spawned.length, 0);
});

test("a missing helper program is reported once and the turn carries on", async () => {
	const r = rig("linux", { failWith: "ENOENT" });
	r.hold.acquire();
	await Promise.resolve();
	r.hold.release();
	r.hold.acquire();
	assert.deepEqual(r.unavailable, ["missing"]);
	assert.equal(r.spawned.length, 1, "it does not try again");
});
