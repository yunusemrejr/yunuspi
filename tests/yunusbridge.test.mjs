// Live sessions of different harnesses in one workspace see each other and exchange messages
// through the files of docs/BRIDGE.md.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";

const bridge = await import(pathToFileURL(path.resolve(import.meta.dirname, "../agent/extensions/lib/yunusbridge.ts")));
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "yunusbridge-test-"));
test.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
let counter = 0;
const freshRoot = () => path.join(scratch, `root-${++counter}`);
const PREFIX = { yunuspi: "yp", yunusclaude: "yc", yunusantigravity: "ag", yunuscodex: "ycx" };
const open = (root, harness, hex, overrides = {}) => bridge.openSession({
	harness, id: `${PREFIX[harness]}-${hex}`, name: `${harness}-${hex}`, cwd: "/work/app/sub", workspace: "/work/app", wakes: harness !== "yunusantigravity", root, ...overrides,
});
const recordOf = (root, id) => JSON.parse(fs.readFileSync(path.join(root, "sessions", `${id}.json`), "utf8"));
const writeRecord = (root, record) => fs.writeFileSync(path.join(root, "sessions", `${record.id}.json`), JSON.stringify(record));

test("YunusCodex peers can exchange protocol v1 messages in both directions", () => {
	const root = freshRoot();
	const pi = open(root, "yunuspi", "aaaa");
	const codex = open(root, "yunuscodex", "bbbb");
	assert.equal(pi.peers()[0].harness, "yunuscodex");
	assert.equal(pi.send("ycx-bbbb", "Pi to Codex").ok, true);
	assert.equal(codex.send("yp-aaaa", "Codex to Pi").ok, true);
	const toCodex = codex.receive();
	const toPi = pi.receive();
	assert.equal(toCodex[0].message.text, "Pi to Codex");
	assert.equal(toPi[0].message.text, "Codex to Pi");
	toCodex[0].done();
	toPi[0].done();
});
/** A process that is gone: its pid is free again. */
const deadPid = () => new Promise((resolve) => {
	const child = spawn(process.execPath, ["-e", ""]);
	child.on("exit", () => resolve(child.pid));
});

test("the directory comes from YUNUSBRIDGE_DIR, then XDG_RUNTIME_DIR, then the temp folder", () => {
	assert.equal(bridge.bridgeRoot({ YUNUSBRIDGE_DIR: "/a/b" }), "/a/b");
	assert.equal(bridge.bridgeRoot({ XDG_RUNTIME_DIR: "/run/user/1" }), "/run/user/1/yunusbridge");
	assert.match(bridge.bridgeRoot({}), /yunusbridge-[^/]+$/);
});

test("a session writes the record of the protocol, in a private directory", () => {
	const root = freshRoot();
	const session = open(root, "yunuspi", "7f3a");
	const record = recordOf(root, "yp-7f3a");
	assert.deepEqual(Object.keys(record).sort(), ["awake", "boot", "cwd", "harness", "heartbeat", "id", "name", "pid", "procStart", "shared", "started", "status", "v", "wakes", "workspace"]);
	assert.equal(record.v, 1);
	assert.equal(record.pid, process.pid);
	assert.equal(record.status, "idle");
	assert.equal(record.wakes, true);
	assert.equal(record.shared, false);
	if (process.platform === "linux") {
		assert.equal(record.procStart, fs.readFileSync("/proc/self/stat", "utf8").slice(fs.readFileSync("/proc/self/stat", "utf8").lastIndexOf(")") + 2).split(" ")[19]);
		assert.equal(record.boot, fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim());
		assert.ok(record.awake > 0);
		assert.equal(fs.statSync(root).mode & 0o777, 0o700);
	}
	assert.deepEqual(fs.readdirSync(path.join(root, "sessions")), ["yp-7f3a.json"], "no temporary file is left behind");
	session.setStatus("busy");
	assert.equal(recordOf(root, "yp-7f3a").status, "busy");
	session.close();
	assert.equal(fs.existsSync(path.join(root, "sessions", "yp-7f3a.json")), false);
	assert.equal(fs.existsSync(path.join(root, "inbox", "yp-7f3a")), false);
});

test("peers are the live sessions of the same workspace; dead ones are swept with their inbox", async () => {
	const root = freshRoot();
	const me = open(root, "yunuspi", "aaaa");
	const claude = open(root, "yunusclaude", "bbbb");
	open(root, "yunusclaude", "cccc", { workspace: "/work/other" });
	assert.deepEqual(me.peers().map((peer) => peer.name), ["yunusclaude-bbbb"]);

	const ghost = { ...recordOf(root, "yc-bbbb"), id: "ag-dead", harness: "yunusantigravity", name: "yunusantigravity-dead", pid: await deadPid() };
	writeRecord(root, ghost);
	fs.mkdirSync(path.join(root, "inbox", "ag-dead"), { recursive: true });
	assert.equal(me.peers().some((peer) => peer.id === "ag-dead"), false, "a missing process is not a peer");
	me.heartbeat();
	assert.equal(fs.existsSync(path.join(root, "sessions", "ag-dead.json")), false);
	assert.equal(fs.existsSync(path.join(root, "inbox", "ag-dead")), false);
	claude.close();
	assert.deepEqual(me.peers(), []);
});

test("unread mail of a killed session waits a day and goes to the next one of its harness, once", async () => {
	const root = freshRoot();
	const me = open(root, "yunuspi", "aaaa");
	for (const [id, harness] of [["yp-dead", "yunuspi"], ["yc-dead", "yunusclaude"], ["ogpi-dead", "yunuspi"]]) {
		open(root, harness, "dead", { id, name: id });
		const live = { id };
		assert.equal(me.send(live.id, `for ${id}`).ok, true);
		writeRecord(root, { ...recordOf(root, live.id), pid: await deadPid() });
		me.heartbeat();
		assert.equal(fs.existsSync(path.join(root, "inbox", live.id)), true, "kept while it holds a message");
	}
	assert.deepEqual(open(root, "yunuspi", "other", { workspace: "/work/other" }).receive(), []);
	assert.deepEqual(open(root, "yunuspi", "next").receive().map((item) => item.message.text), ["for yp-dead"]);
	assert.deepEqual(open(root, "yunuspi", "later").receive(), []);
	bridge.sweep(root, Date.now() + bridge.UNREAD_KEEP_MS + 1000);
	assert.equal(fs.readdirSync(path.join(root, "inbox")).some((name) => name.includes("dead")), false, "a day later it is gone");
});

test("a recycled pid is not the session: the start time must match", { skip: process.platform !== "linux" }, () => {
	const root = freshRoot();
	const me = open(root, "yunuspi", "aaaa");
	open(root, "yunusclaude", "bbbb");
	const record = recordOf(root, "yc-bbbb");
	assert.equal(bridge.isLive(record), true);
	assert.equal(bridge.isLive({ ...record, procStart: "1" }), false);
	writeRecord(root, { ...record, procStart: "1" });
	assert.deepEqual(me.peers(), []);
});

test("a shared process needs a recent heartbeat; the awake clock ignores a suspend", () => {
	const root = freshRoot();
	open(root, "yunusantigravity", "dddd", { shared: true });
	const record = recordOf(root, "ag-dddd");
	const now = Date.now();
	assert.equal(bridge.isLive(record, now), true);
	const here = { awake: 4 * 3600_000, boot: "test-boot" };
	const sameBoot = { ...record, awake: 3600_000, boot: here.boot };
	assert.equal(bridge.heartbeatIsRecent(sameBoot, now, here), false, "three awake hours without a heartbeat");
	assert.equal(bridge.heartbeatIsRecent({ ...sameBoot, awake: here.awake - 1000, heartbeat: now - 9 * 3600_000 }, now, here), true, "nine wall hours of suspend are not awake time");
	assert.equal(bridge.heartbeatIsRecent({ ...sameBoot, boot: "another-boot", heartbeat: now - 3 * 3600_000 }, now, here), false, "another boot falls back to the wall clock");
	assert.equal(bridge.heartbeatIsRecent({ ...sameBoot, awake: 0, heartbeat: now - 3 * 3600_000 }, now, { awake: 0, boot: "" }), false, "platforms without a boot clock use wall time");
	assert.equal(bridge.isLive({ ...record, shared: false, awake: 1 }, now), true);
});

test("send checks the text, the peer and the workspace; the message is the file of the protocol", () => {
	const root = freshRoot();
	const me = open(root, "yunuspi", "aaaa");
	const claude = open(root, "yunusclaude", "bbbb");
	open(root, "yunusclaude", "cccc", { workspace: "/work/other" });
	assert.equal(me.send("yunusclaude-bbbb", "").ok, false);
	assert.equal(me.send("yunusclaude-bbbb", "x".repeat(8001)).ok, false);
	assert.equal(me.send("yunusclaude-bbbb", "😀".repeat(8000)).ok, true, "characters, not UTF-16 units");
	assert.match(me.send("yunusclaude-cccc", "hi").error, /No live session/, "another workspace is out of reach");
	assert.match(me.send("nobody", "hi").error, /No live session/);
	assert.equal(me.send("yp-bbbb", "hello").ok, false, "the id of the other session is yc-bbbb");
	const ok = me.send("yc-bbbb", "run the tests, please");
	assert.equal(ok.ok, true);
	assert.match(ok.id, /^\d{13}-[0-9a-f]{8}$/);
	const file = path.join(root, "inbox", "yc-bbbb", `${ok.id}.json`);
	const message = JSON.parse(fs.readFileSync(file, "utf8"));
	assert.deepEqual(message, { v: 1, id: ok.id, from: { id: "yp-aaaa", harness: "yunuspi", name: "yunuspi-aaaa" }, to: "yc-bbbb", workspace: "/work/app", text: "run the tests, please", sent: message.sent });
	assert.equal(claude.peers()[0].name, "yunuspi-aaaa");
});

test("a receiver claims by rename, hands the text over once and deletes the claimed file when delivered", () => {
	const root = freshRoot();
	const me = open(root, "yunuspi", "aaaa");
	const claude = open(root, "yunusclaude", "bbbb");
	const first = claude.send("yp-aaaa", "first");
	const second = claude.send("yp-aaaa", "second");
	assert.ok(first.ok && second.ok);
	const batch = me.receive();
	assert.deepEqual(batch.map((item) => item.message.text).sort(), ["first", "second"]);
	assert.deepEqual(fs.readdirSync(path.join(root, "inbox", "yp-aaaa")).filter((name) => name.endsWith(".json")), [], "claimed out of the inbox");
	assert.equal(fs.readdirSync(path.join(root, "inbox", "yp-aaaa", ".taken")).length, 2);
	assert.deepEqual(me.receive(), [], "nothing is offered twice while it is being delivered");
	batch[0].done();
	assert.equal(fs.readdirSync(path.join(root, "inbox", "yp-aaaa", ".taken")).length, 1);
	batch[1].abandon();
	assert.deepEqual(me.receive({ startup: true }).map((item) => item.message.text), [batch[1].message.text], "on start the unfinished claim is offered again");
});

test("a claim left for two minutes is delivered again, a delivered id never is", () => {
	const root = freshRoot();
	const me = open(root, "yunuspi", "aaaa");
	const claude = open(root, "yunusclaude", "bbbb");
	claude.send("yp-aaaa", "stuck");
	const [item] = me.receive();
	item.abandon();
	assert.deepEqual(me.receive(), [], "a fresh claim waits");
	const taken = path.join(root, "inbox", "yp-aaaa", ".taken", `${item.message.id}.json`);
	const old = (Date.now() - 3 * 60_000) / 1000;
	fs.utimesSync(taken, old, old);
	const [again] = me.receive();
	assert.equal(again.message.text, "stuck");
	again.done();
	fs.writeFileSync(taken, JSON.stringify(item.message));
	fs.utimesSync(taken, old, old);
	assert.deepEqual(me.receive(), [], "the id was delivered before");
	assert.equal(fs.existsSync(taken), false);
});

test("a message for another session, another workspace or in a broken shape is dropped", () => {
	const root = freshRoot();
	const me = open(root, "yunuspi", "aaaa");
	const inbox = path.join(root, "inbox", "yp-aaaa");
	const good = { v: 1, id: "1765280031234-a1b2c3d4", from: { id: "yc-bbbb", harness: "yunusclaude", name: "yunusclaude-bbbb" }, to: "yp-aaaa", workspace: "/work/app", text: "ok", sent: 1765280031234 };
	const drop = (override, id = good.id) => fs.writeFileSync(path.join(inbox, `${id}.json`), JSON.stringify({ ...good, id, ...override }));
	drop({ workspace: "/work/other" }, "1765280031235-a1b2c3d4");
	drop({ to: "yp-zzzz" }, "1765280031236-a1b2c3d4");
	drop({ text: "" }, "1765280031237-a1b2c3d4");
	drop({ from: { id: "x", harness: "nobody", name: "n" } }, "1765280031238-a1b2c3d4");
	fs.writeFileSync(path.join(inbox, "1765280031239-a1b2c3d4.json"), "{not json");
	fs.writeFileSync(path.join(inbox, "notes.txt"), "stray");
	drop({});
	assert.deepEqual(me.receive().map((item) => item.message.text), ["ok"]);
	assert.deepEqual(fs.readdirSync(path.join(inbox, ".taken")), ["1765280031234-a1b2c3d4.json"], "the rest was deleted");
});

test("an inbox holds at most 128 messages", () => {
	const root = freshRoot();
	const me = open(root, "yunuspi", "aaaa");
	open(root, "yunusclaude", "bbbb");
	for (let n = 0; n < 128; n++) assert.equal(me.send("yc-bbbb", `m${n}`).ok, true);
	assert.match(me.send("yc-bbbb", "one more").error, /full/);
});

const posix = process.platform === "win32" ? { skip: "no POSIX modes or owners" } : {};
const notRoot = process.platform === "win32" || process.getuid() === 0 ? { skip: "needs an unprivileged user" } : {};

test("a bridge folder that is a link, or that another user owns, is refused and not changed", posix, () => {
	const outside = path.join(scratch, "outside");
	const linked = (make) => {
		fs.mkdirSync(outside, { recursive: true, mode: 0o755 });
		fs.chmodSync(outside, 0o755);
		const root = freshRoot();
		make(root);
		assert.throws(() => open(root, "yunuspi", "aaaa"), /not a plain directory/);
		assert.equal(fs.statSync(outside).mode & 0o777, 0o755, "the target of the link was not chmod-ed into use");
		assert.deepEqual(fs.readdirSync(outside), [], "nothing was written through the link");
	};
	linked((root) => fs.symlinkSync(outside, root));
	linked((root) => { fs.mkdirSync(root, { mode: 0o700 }); fs.symlinkSync(outside, path.join(root, "sessions")); });
	linked((root) => { fs.mkdirSync(root, { mode: 0o700 }); fs.symlinkSync(outside, path.join(root, "inbox")); });
	linked((root) => { fs.mkdirSync(path.join(root, "inbox"), { recursive: true, mode: 0o700 }); fs.symlinkSync(outside, path.join(root, "inbox", "yp-aaaa")); });

	const root = freshRoot();
	fs.mkdirSync(root, { mode: 0o755 });
	fs.chmodSync(root, 0o755);
	const getuid = process.getuid;
	process.getuid = () => getuid.call(process) + 1;
	try {
		assert.throws(() => open(root, "yunuspi", "aaaa"), /belongs to another user/);
	} finally {
		process.getuid = getuid;
	}
	assert.equal(fs.statSync(root).mode & 0o777, 0o755, "a folder of someone else is not chmod-ed into use");
});

test("an existing root of this user with loose permissions is closed to others", posix, () => {
	const root = freshRoot();
	fs.mkdirSync(root, { mode: 0o755 });
	fs.chmodSync(root, 0o755);
	open(root, "yunuspi", "aaaa");
	assert.equal(fs.statSync(root).mode & 0o777, 0o700);
});

test("the id holds the session and the process, so two processes of one saved session differ", () => {
	const id = bridge.bridgeId("yp", "0193F2A4-77c1-7d0a-9b1e-4c3d2a1b0f99", 4242);
	assert.equal(id, `yp-0193f2a4-${(4242).toString(36)}`);
	assert.match(id, /^[a-z0-9-]{4,64}$/);
	assert.notEqual(id, bridge.bridgeId("yp", "0193F2A4-77c1-7d0a-9b1e-4c3d2a1b0f99", 4243));
	assert.match(bridge.bridgeId("yp", "", 7), /^[a-z0-9-]{4,64}$/, "an empty session id still makes a valid id");
	assert.match(bridge.bridgeId("yp", "ab", process.pid), /^[a-z0-9-]{4,64}$/);
	const root = freshRoot();
	const first = open(root, "yunuspi", "x", { id: bridge.bridgeId("yp", "same-saved-session", 100) });
	const second = open(root, "yunuspi", "x", { id: bridge.bridgeId("yp", "same-saved-session", 200), pid: process.pid });
	second.close();
	assert.equal(fs.existsSync(path.join(root, "sessions", `${first.id}.json`)), true, "closing one does not remove the other");
	assert.equal(fs.existsSync(path.join(root, "inbox", first.id)), true);
});

test("a sender never creates an inbox: a missing one means the peer is gone", () => {
	const root = freshRoot();
	const me = open(root, "yunuspi", "aaaa");
	const claude = open(root, "yunusclaude", "bbbb");
	assert.equal(fs.existsSync(path.join(root, "inbox", "yc-bbbb", ".taken")), true, "the receiver made its inbox when it registered");
	fs.rmSync(path.join(root, "inbox", "yc-bbbb"), { recursive: true });
	const sent = me.send("yc-bbbb", "anyone there?");
	assert.equal(sent.ok, false);
	assert.match(sent.error, /no inbox/);
	assert.equal(fs.existsSync(path.join(root, "inbox", "yc-bbbb")), false);
	claude.receive();
	assert.equal(me.send("yc-bbbb", "back again").ok, true, "the receiver makes its inbox again when it reads");
});

test("the inbox exists before the record is visible", notRoot, () => {
	const root = freshRoot();
	open(root, "yunuspi", "aaaa");
	const sessions = path.join(root, "sessions");
	fs.chmodSync(sessions, 0o500);
	try {
		assert.throws(() => open(root, "yunusclaude", "bbbb"));
	} finally {
		fs.chmodSync(sessions, 0o700);
	}
	assert.equal(fs.existsSync(path.join(root, "inbox", "yc-bbbb", ".taken")), true, "the inbox came first");
	assert.equal(fs.existsSync(path.join(sessions, "yc-bbbb.json")), false);
});

test("an inbox without a record is removed only after 60 seconds", () => {
	const root = freshRoot();
	const me = open(root, "yunuspi", "aaaa");
	const orphan = path.join(root, "inbox", "yc-gone");
	fs.mkdirSync(orphan);
	const now = Date.now();
	bridge.sweep(root, now + 30_000);
	assert.equal(fs.existsSync(orphan), true, "a session that is starting has not written its record yet");
	bridge.sweep(root, now + 90_000);
	assert.equal(fs.existsSync(orphan), false);
	assert.equal(fs.existsSync(path.join(root, "inbox", me.id)), true, "the inbox of a live session stays");
});

test("a claimed file that cannot be read stays for redelivery; one that is not a message is deleted", notRoot, () => {
	const root = freshRoot();
	const me = open(root, "yunuspi", "aaaa");
	const claude = open(root, "yunusclaude", "bbbb");
	const sent = claude.send("yp-aaaa", "read me later");
	assert.ok(sent.ok);
	const inbox = path.join(root, "inbox", "yp-aaaa");
	const unreadable = path.join(inbox, `${sent.id}.json`);
	fs.chmodSync(unreadable, 0o000);
	assert.deepEqual(me.receive(), [], "nothing to hand over while the read fails");
	const claimed = path.join(inbox, ".taken", `${sent.id}.json`);
	assert.equal(fs.existsSync(claimed), true, "the claimed file was not deleted");
	fs.chmodSync(claimed, 0o600);
	assert.deepEqual(me.receive({ startup: true }).map((item) => item.message.text), ["read me later"], "a restart offers it again");

	fs.writeFileSync(path.join(inbox, "1765280031239-a1b2c3d4.json"), "{not json");
	assert.deepEqual(me.receive(), []);
	assert.equal(fs.existsSync(path.join(inbox, ".taken", "1765280031239-a1b2c3d4.json")), false, "text that is not JSON is deleted");
});
