// A running turn holds the machine awake through a helper process; the hold outlives the turn by a minute.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const { createKeepAwake, holdCommand, spawnHold, RELEASE_DELAY_MS } = await import(pathToFileURL(path.resolve(import.meta.dirname, "../agent/extensions/keep-awake.ts")));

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

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const until = async (condition) => {
	const deadline = Date.now() + 5000;
	while (!condition()) {
		if (Date.now() > deadline) throw new Error("the process did not end");
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
};

test("releasing the hold ends the helper and the program it runs, not only the helper", { skip: process.platform === "win32" }, async () => {
	const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "keep-awake-"));
	const file = path.join(scratch, "grandchild");
	try {
		// `sh` stands for systemd-inhibit and the `sleep` it starts for tail: a signal to `sh` alone leaves `sleep` running.
		const hold = spawnHold("sh", ["-c", `sleep 300 & echo $! > '${file}'; wait`]);
		const exited = new Promise((resolve) => hold.on("exit", resolve));
		await until(() => fs.existsSync(file) && fs.readFileSync(file, "utf8").trim() !== "");
		const grandchild = Number(fs.readFileSync(file, "utf8"));
		assert.equal(alive(grandchild), true);
		assert.equal(hold.kill("SIGTERM"), true);
		await exited;
		await until(() => !alive(grandchild));
	} finally {
		fs.rmSync(scratch, { recursive: true, force: true });
	}
});

test("a helper that cannot be signalled as a group is signalled directly", () => {
	const killed = [];
	const hold = spawnHold("caffeinate", [], () => ({ pid: undefined, kill: (signal) => { killed.push(signal); return true; }, on() {}, unref() {} }));
	assert.equal(hold.kill("SIGTERM"), true);
	assert.deepEqual(killed, ["SIGTERM"]);
});
