// The Rust store and the JavaScript SessionManager read and write the same files.
// Needs `npm run build:core` and cargo. All content here is synthetic.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SessionManager } from "../../core/coding-agent/src/core/session-manager.js";
import { withSessionWriteLock } from "../../core/coding-agent/src/utils/session-write-lock.js";

const workspace = fileURLToPath(new URL("..", import.meta.url));
const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "yp-interop-")));
after(() => fs.rmSync(scratch, { recursive: true, force: true }));

execFileSync("cargo", ["build", "--quiet", "--locked", "-p", "yp-session", "--example", "session-tool"], {
  cwd: workspace,
  stdio: "inherit",
});
const target = path.resolve(workspace, process.env.CARGO_TARGET_DIR ?? "target");
const tool = path.join(target, "debug", "examples", process.platform === "win32" ? "session-tool.exe" : "session-tool");

const rust = (...args) => JSON.parse(execFileSync(tool, args, { encoding: "utf8" }));
const folder = (name) => {
  const dir = path.join(scratch, name);
  fs.mkdirSync(dir);
  return dir;
};
// What JSON keeps: `undefined` fields of in-memory entries are not part of a file.
const plain = (value) => JSON.parse(JSON.stringify(value));

function assertSameSession(manager, summary) {
  assert.equal(manager.getSessionId(), summary.sessionId);
  assert.deepEqual(plain(manager.getEntries()), summary.entries);
  assert.equal(manager.getLeafId(), summary.leaf);
  assert.deepEqual(manager.getBranch().map((entry) => entry.id), summary.branch);
  assert.equal(manager.getSessionName() ?? null, summary.name);
  const labels = Object.fromEntries(
    summary.entries.map((entry) => [entry.id, manager.getLabel(entry.id)]).filter(([, label]) => label),
  );
  assert.deepEqual(labels, summary.labels);
  const children = new Map();
  const walk = (node) => {
    children.set(node.entry.id, node.children.map((child) => child.entry.id));
    node.children.forEach(walk);
  };
  const roots = manager.getTree();
  roots.forEach(walk);
  assert.deepEqual(roots.map((node) => node.entry.id), summary.roots);
  // Entries written within one millisecond may be ordered either way by their equal timestamps.
  for (const [id, below] of summary.children) assert.deepEqual([...children.get(id)].sort(), [...below].sort());
}

test("a session written by Rust opens in JavaScript, and back after JavaScript appends", () => {
  const written = rust("write", folder("from-rust"), scratch);
  const before = fs.readFileSync(written.file);
  if (process.platform !== "win32") assert.equal(fs.statSync(written.file).mode & 0o777, 0o600);

  const manager = SessionManager.open(written.file);
  assert.deepEqual(fs.readFileSync(written.file), before, "opening neither repairs nor migrates");
  assert.equal(manager.getHeader().cwd, scratch);
  assertSameSession(manager, written);
  assert.equal(manager.getSessionName(), "A name");
  assert.ok(manager.buildSessionContext().messages.length >= 2);
  const kinds = new Set(manager.getEntries().map((entry) => entry.type));
  assert.equal(kinds.size, 9, [...kinds].join(" "));

  manager.appendMessage({ role: "assistant", content: [{ type: "text", text: "from js" }], usage: { cost: { total: 1e21 } } });
  manager.appendCustomEntry("example-state", { ratio: 0.1 + 0.2, tiny: 5e-324, text: " " });
  manager.appendSummaryUsageReceipt({ id: "receipt" });
  manager.appendLabelChange(written.leaf, "again");
  assertSameSession(manager, rust("dump", written.file));
});

test("a session written by JavaScript opens in Rust and takes an append", () => {
  const manager = SessionManager.create(scratch, folder("from-js"));
  manager.appendMessage({ role: "user", content: "hello", timestamp: 1 });
  manager.appendMessage({ role: "assistant", content: [], timestamp: 2 });
  assertSameSession(manager, rust("dump", manager.getSessionFile()));

  const appended = rust("append", manager.getSessionFile(), "from rust");
  assertSameSession(SessionManager.open(manager.getSessionFile()), appended);
});

test("Rust waits for and then respects a lock held by JavaScript", () => {
  const written = rust("write", folder("locked"), scratch);
  const before = fs.readFileSync(written.file);
  const result = withSessionWriteLock(written.file, () =>
    spawnSync(tool, ["append", written.file, "blocked"], { encoding: "utf8" }),
  );
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Busy/);
  assert.deepEqual(fs.readFileSync(written.file), before);
});

const jsonl = (records) => records.map((record) => `${JSON.stringify(record)}\n`).join("");

/** Both implementations open their own copy; returns what each left in its folder. */
function openBoth(name, content) {
  return ["js", "rust"].map((side) => {
    const dir = folder(`${name}-${side}`);
    const file = path.join(dir, "session.jsonl");
    fs.writeFileSync(file, content, { mode: 0o600 });
    if (side === "js") SessionManager.open(file);
    else rust("dump", file);
    return fs.readdirSync(dir).sort().map((entry) => [
      entry.replace(/[0-9a-f-]{36}$/, "<id>"),
      fs.readFileSync(path.join(dir, entry), "utf8"),
    ]);
  });
}

test("old formats are migrated alike", () => {
  const v1 = jsonl([
    { type: "session", id: "old", timestamp: "2025-01-01T00:00:00.000Z", cwd: "/home/user/project" },
    { type: "message", timestamp: "2025-01-01T00:00:01.000Z", message: { role: "user", content: "a" } },
    { type: "message", timestamp: "2025-01-01T00:00:02.000Z", message: { role: "hookMessage", content: "b" } },
    { type: "compaction", timestamp: "2025-01-01T00:00:03.000Z", summary: "s", firstKeptEntryIndex: 2, tokensBefore: 5 },
  ]);
  const [js, ours] = openBoth("v1", v1);
  // Ids are random: number them by first appearance.
  const numbered = (text) => {
    const seen = new Map();
    return text.replace(/"[0-9a-f]{8}"/g, (id) => seen.get(id) ?? seen.set(id, `"#${seen.size}"`).get(id));
  };
  assert.equal(ours.length, 1);
  assert.equal(numbered(ours[0][1]), numbered(js[0][1]));
});

test("an interrupted tail is repaired alike", () => {
  const header = jsonl([{ type: "session", version: 3, id: "tail", timestamp: "t", cwd: "/home/user/project" }]);
  const record = { type: "message", id: "a", parentId: null, message: { role: "user" } };
  for (const [name, tail] of [
    ["partial", '{"type":"mess'],
    ["complete", JSON.stringify(record)],
    ["untyped", "{}"],
    ["blank", "  "],
  ]) {
    const [js, ours] = openBoth(`tail-${name}`, header + tail);
    assert.deepEqual(ours, js, name);
  }
});

test("both refuse a newer format and leave the file alone", () => {
  const file = path.join(folder("newer"), "session.jsonl");
  const content = jsonl([{ type: "session", version: 4, id: "new" }]);
  fs.writeFileSync(file, content);
  assert.throws(() => SessionManager.open(file), /session format 4/);
  assert.match(spawnSync(tool, ["dump", file], { encoding: "utf8" }).stderr, /NewerVersion/);
  assert.equal(fs.readFileSync(file, "utf8"), content);
});
