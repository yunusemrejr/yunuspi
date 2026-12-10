// The Rust tools and the JavaScript tools give the same results and leave the same files.
// Needs `npm run build:core` and cargo. grep and find also need `rg` and `fd` on the path;
// YP_REQUIRE_SEARCH=1 turns their absence into a failure. All content here is synthetic.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import zlib from "node:zlib";
import { AgentToolError } from "../../core/agent/src/harness/types.js";

const workspace = fileURLToPath(new URL("..", import.meta.url));
const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "yp-tools-")));
const agentDir = path.join(scratch, "agent");
fs.mkdirSync(agentDir);
process.env.PI_CODING_AGENT_DIR = agentDir;
// A user's ripgrep settings change neither search.
process.env.RIPGREP_CONFIG_PATH = path.join(scratch, "ripgreprc");
fs.writeFileSync(process.env.RIPGREP_CONFIG_PATH, "--ignore-case\n");
// Windows cannot remove the folder of a process Git Bash left behind until it ends.
after(() => fs.promises.rm(scratch, { recursive: true, force: true, maxRetries: 25, retryDelay: 100 }));

execFileSync("cargo", ["build", "--quiet", "--locked", "-p", "yp-tools", "--example", "tool-run"], {
  cwd: workspace,
  stdio: "inherit",
});
const target = path.resolve(workspace, process.env.CARGO_TARGET_DIR ?? "target");
const windows = process.platform === "win32";
const runner = path.join(target, "debug", "examples", windows ? "tool-run.exe" : "tool-run");

const factories = {};
for (const [name, factory] of Object.entries({
  read: "createReadToolDefinition", write: "createWriteToolDefinition", edit: "createEditToolDefinition",
  ls: "createLsToolDefinition", grep: "createGrepToolDefinition", find: "createFindToolDefinition",
  bash: "createBashToolDefinition", powershell: "createPowerShellToolDefinition",
})) factories[name] = (await import(`../../core/coding-agent/src/core/tools/${name}.js`))[factory];

const plain = (value) => JSON.parse(JSON.stringify(value));

function javascript(root, calls, { model, abortAfterMs } = {}) {
  const controller = new AbortController();
  if (abortAfterMs !== undefined) setTimeout(() => controller.abort(), abortAfterMs);
  return Promise.all(calls.map(({ tool, args }) => {
    const definition = factories[tool](root);
    // The shells read the session from the context; without one they name none.
    const context = tool === "bash" || tool === "powershell" ? undefined
      : { cwd: root, model: model && { input: model.images ? ["text", "image"] : ["text"] } };
    return (async () => {
      const input = structuredClone(args);
      const prepared = definition.prepareArguments ? definition.prepareArguments(input) : input;
      const result = await definition.execute("call", prepared, controller.signal, undefined, context);
      return plain({ ok: true, content: result.content, details: result.details ?? null });
    })().catch((error) => plain({ ok: false, error: error.message, details: AgentToolError.detailsOf(error) ?? null }));
  }));
}

function rust(root, calls, { model, abortAfterMs } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(runner, [], { stdio: ["pipe", "pipe", "inherit"] });
    const chunks = [];
    child.stdout.on("data", (chunk) => chunks.push(chunk));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) reject(new Error(`tool-run exited ${code}`));
      else resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    });
    child.stdin.end(JSON.stringify({ calls, cwd: root, agentDir, model, abortAfterMs }));
  });
}

/** Replaces the fixture folder and temporary file names, and inlines what those files hold. */
function normalize(results, root) {
  const escaped = JSON.stringify(root).slice(1, -1);
  return results.map((result) => {
    const file = result.details?.fullOutputPath;
    let json = JSON.stringify(result);
    if (file) {
      const name = path.basename(file);
      assert.match(name, /^pi-[a-z]+-[0-9a-f]{16}\.log$/);
      json = json.replaceAll(JSON.stringify(file).slice(1, -1), `<spill ${name.split("-")[1]}>`);
    }
    // Twice escaped inside the conflict help and image notes.
    json = json.replaceAll(JSON.stringify(escaped).slice(1, -1), "<root>").replaceAll(escaped, "<root>");
    const value = JSON.parse(json);
    if (file) value.spilled = fs.readFileSync(file, "utf8").replaceAll(root, "<root>");
    return value;
  });
}

function tree(root, folder = "") {
  const out = {};
  for (const entry of fs.readdirSync(path.join(root, folder), { withFileTypes: true })) {
    const name = path.posix.join(folder, entry.name);
    if (entry.isDirectory()) Object.assign(out, { [`${name}/`]: "" }, tree(root, name));
    else if (entry.isSymbolicLink()) out[name] = "link";
    else if (entry.isFile()) out[name] = fs.readFileSync(path.join(root, name)).toString("base64");
  }
  return out;
}

let fixtures = 0;
function fixture(files) {
  const root = path.join(scratch, `f${++fixtures}`);
  fs.mkdirSync(root);
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(root, name);
    if (name.endsWith("/")) fs.mkdirSync(file, { recursive: true });
    else {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content);
    }
  }
  return root;
}

/** One line around the first place two results part, so a CI log shows every mismatch. */
function difference(js, rs) {
  const [a, b] = [js, rs].map((value) => JSON.stringify(value));
  let at = 0;
  while (at < a.length && a[at] === b[at]) at++;
  const around = (text) => text.slice(Math.max(0, at - 80), at + 220);
  return `js=${around(a)} rs=${around(b)}`;
}

/** Runs the calls on two copies of the fixture and compares results and files. */
async function same(files, calls, options = {}) {
  const roots = [fixture(files), fixture(files)];
  for (const root of roots) options.setup?.(root);
  const timed = async (side, run, root) => {
    const started = Date.now();
    const results = await run(root, calls, options);
    const took = Date.now() - started;
    assert.ok(took < (options.within ?? Infinity), `${side} took ${took} ms: it waited for a stopped or left-behind process`);
    return normalize(results, root);
  };
  const js = await timed("javascript", javascript, roots[0]);
  const rs = await timed("rust", rust, roots[1]);
  const tidy = options.tidy ?? ((value) => value);
  const parted = [];
  for (const [i, call] of calls.entries()) {
    if (isDeepStrictEqual(tidy(rs[i]), tidy(js[i]))) continue;
    parted.push(`${call.tool} ${JSON.stringify(call.args).slice(0, 120)}`);
    console.log(`PARITY ${parted.at(-1)} ${difference(tidy(js[i]), tidy(rs[i]))}`);
  }
  assert.ok(!parted.length, `results differ: ${parted.join("; ").slice(0, 600)}`);
  assert.deepEqual(tree(roots[1]), tree(roots[0]));
  return js;
}

/** One fixture per call, for calls that change what the next would see. */
async function each(files, calls) {
  for (const call of calls) await same(files, [call]);
}

const read = (file, rest) => ({ tool: "read", args: { path: file, ...rest } });
const write = (file, content) => ({ tool: "write", args: { path: file, content } });
const edit = (file, edits, rest) => ({ tool: "edit", args: { path: file, edits, ...rest } });
const change = (oldText, newText) => ({ oldText, newText });
const ls = (args = {}) => ({ tool: "ls", args });
const bash = (command, rest) => ({ tool: "bash", args: { command, ...rest } });
const numbered = (count, text = "line") => Array.from({ length: count }, (_, i) => `${text} ${i + 1}`).join("\n");

test("names, descriptions and schemas match", () => {
  const specs = JSON.parse(execFileSync(runner, ["specs"], { encoding: "utf8" }));
  for (const [name, factory] of Object.entries(factories)) {
    const { label, description, promptSnippet, promptGuidelines, parameters } = factory(scratch);
    assert.deepEqual(specs[name], plain({ name, label, description, promptSnippet, promptGuidelines, parameters }), name);
  }
});

test("read: text, ranges, limits, spills and errors", async () => {
  const files = {
    "a.txt": "one\ntwo\nthree\n",
    "crlf.txt": "﻿one\r\ntwo\r\n",
    "empty.txt": "",
    "bytes.bin": Buffer.from([0x61, 0xff, 0xfe, 0x0a, 0xc3]),
    "long.txt": numbered(5000),
    "wide.txt": numbered(900, "x".repeat(100)),
    "huge-line.txt": `${"y".repeat(60000)}\nnext`,
    "big.txt": numbered(40000, "row"),
    "notes.md": "# Garden\n\nThe roses open in May.\n",
    "src/components/Button.tsx": "export {};\n",
    "dir/inside.txt": "x",
  };
  const calls = [
    read("a.txt"), read("a.txt", { offset: 2 }), read("a.txt", { limit: 1 }), read("a.txt", { offset: 4 }),
    read("a.txt", { offset: 9 }), read("a.txt", { limit: 0 }), read("@a.txt", { offset: 0, limit: 10 }),
    read("crlf.txt"), read("empty.txt"), read("bytes.bin"), read("long.txt"), read("long.txt", { offset: 100, limit: 3 }),
    read("long.txt", { offset: 10, limit: 2500 }), read("wide.txt"), read("huge-line.txt"), read("huge-line.txt", { offset: 2 }),
    read("big.txt", { offset: 30000, limit: 4 }), read("notes.md"), read("notes.md", { limit: 1 }),
    read("dir"), read("missing.txt"), read("src/component/button.tsx"), read("a.txt/inside"), read("lib/Button.tsx"),
    // Rooted but without a drive on Windows, and absolute with one.
    read("/no-such-yp/a.txt"), read(path.join(scratch, "no-such-yp", "a.txt")),
    // The hash an edit's expectedHash names comes only with the whole file, offset 1 or none.
    read("a.txt", { offset: 1 }), read("a.txt", { limit: 10 }), read("crlf.txt", { offset: 1, limit: 3 }), read("crlf.txt", { limit: 1 }),
  ];
  const results = await same(files, calls);
  const result = (...call) => results[calls.findIndex((other) => isDeepStrictEqual(other, read(...call)))];
  for (const whole of [result("a.txt"), result("a.txt", { offset: 1 }), result("a.txt", { limit: 10 }), result("crlf.txt")]) {
    assert.match(whole.details.contentHash, /^[0-9a-f]{24}$/);
  }
  assert.equal(result("crlf.txt", { offset: 1, limit: 3 }).details.contentHash, result("crlf.txt").details.contentHash);
  for (const partial of [result("a.txt", { offset: 2 }), result("a.txt", { limit: 1 }), result("crlf.txt", { limit: 1 }), result("long.txt")]) {
    assert.equal(partial.details?.contentHash, undefined);
  }
  // The first line alone is over the limit: the notice names a bash fallback and nothing is saved.
  const huge = result("huge-line.txt");
  assert.match(huge.content[0].text, /^\[Line 1 is .* exceeds .* limit\. Use bash: sed -n '1p' /);
  assert.deepEqual(Object.keys(huge.details), ["truncation"]);
  if (!windows) {
    await same({ "real.txt": "linked\n" }, [read("link.txt"), read("gone")], {
      setup: (root) => {
        fs.symlinkSync("real.txt", path.join(root, "link.txt"));
        fs.symlinkSync("nowhere", path.join(root, "gone"));
      },
    });
  }
});

test("read: a busy directory is counted in the hint and one of forty entries is listed", async () => {
  const filled = (name, count) => Object.fromEntries(Array.from({ length: count }, (_, at) => [`${name}/item-${String(at).padStart(4, "0")}.log`, ""]));
  await same({ ...filled("busy", 41), ...filled("forty", 40) }, [
    read("busy"), read("busy/none/report.csv"), read("busy/item-0000.log/deeper"), read("forty"), read("forty/none/report.csv"),
  ]);
});

function bmp(width, height) {
  const row = Math.ceil((width * 3) / 4) * 4;
  const buffer = Buffer.alloc(54 + row * height, 0x40);
  buffer.fill(0, 0, 54);
  buffer.write("BM");
  for (const [at, value] of [[2, buffer.length], [10, 54], [14, 40], [18, width], [22, height]]) buffer.writeUInt32LE(value, at);
  buffer.writeUInt16LE(1, 26);
  buffer.writeUInt16LE(24, 28);
  return buffer;
}

function png(width, height) {
  const chunk = (type, data) => {
    const out = Buffer.alloc(data.length + 12);
    out.writeUInt32BE(data.length);
    out.write(type, 4);
    data.copy(out, 8);
    out.writeUInt32BE(zlib.crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
    return out;
  };
  const header = Buffer.from([0, 0, 0, 0, 0, 0, 0, 0, 8, 2, 0, 0, 0]);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  const pixels = zlib.deflateSync(Buffer.alloc((width * 3 + 1) * height));
  return Buffer.concat([Buffer.from("\x89PNG\r\n\x1a\n", "latin1"), chunk("IHDR", header), chunk("IDAT", pixels), chunk("IEND", Buffer.alloc(0))]);
}

test("read: images", async () => {
  const dot = png(3, 2);
  // Encoders differ, so resized and converted bytes are compared by what is said about them.
  const withoutData = (result) => ({ ...result, content: result.content?.map(({ data, ...block }) => ({ ...block, hasData: !!data })) });
  const files = { "dot.png": dot, "small.bmp": bmp(8, 8), "wide.bmp": bmp(2400, 30), "broken.gif": "GIF89a nothing", "tall.png": png(40, 4100) };
  const [result] = await same(files, [read("dot.png")]);
  assert.equal(result.content[1].data, dot.toString("base64"));
  await same(files, [read("small.bmp"), read("wide.bmp"), read("broken.gif"), read("tall.png")], { tidy: withoutData });
  await same(files, [read("dot.png")], { model: { images: false } });
});

test("write: creation, replacement, order and refusals", async () => {
  const files = { "old.txt": "a much longer previous text\n", "dir/x": "x", file: "f" };
  await same(files, [
    write("new/deep/a.txt", "héllo 🌍\n"), write("old.txt", "short"), write("notes.md", "The roses open in May.\n"),
    write("dir", "x"), write("file/below.txt", "x"), write("", "x"), write("a\nb", "x"),
  ]);
  await same({}, [write("same.txt", "first"), write("same.txt", "second"), read("same.txt")]);
  if (!windows) {
    await same({ "real.txt": "before" }, [write("link.txt", "through")], {
      setup: (root) => fs.symlinkSync("real.txt", path.join(root, "link.txt")),
    });
  }
});

test("edit: matching, endings, errors and receipts", async () => {
  const code = "function add(a, b) {\n  return a + b;\n}\n\nfunction sub(a, b) {\n  return a - b;\n}\n";
  const files = {
    "a.js": code,
    "crlf.txt": "﻿alpha\r\nbeta\r\ngamma\r\n",
    "mixed.txt": "one\r\ntwo\nthree\rfour",
    "fancy.txt": "He said “hello” — twice.   \nThe ﬁle is café ready.\nlast",
    "repeat.txt": "aaaa\nsame\nsame\n",
    "notes.md": "# Garden\n\nThe roses opne in May.\n",
    "bytes.bin": Buffer.from([0xff, 0x00]),
    "dir/x": "x",
  };
  await each(files, [
    edit("a.js", [change("a + b", "a + b + 0")]),
    edit("a.js", [change("function add", "function plus"), change("return a - b;", "return b - a;")]),
    edit("a.js", [change("a - b;\n}", "a;\n}"), change("return a - b;", "return a;")]),
    edit("a.js", [change("add(a, b)", "add(x)"), change("(a, b) {\n  return a + b;", "(y) {}")]),
    edit("a.js", [change("function add(a", "function add(z"), change("add(a, b)", "add(a, c)")]),
    edit("a.js", [change("return a * b;", "x")]),
    edit("a.js", [change("function add", "x"), change("nothing at all here", "y")]),
    edit("a.js", [change("(a, b)", "()")]),
    edit("a.js", [change("", "x")]),
    edit("a.js", [change("a + b", "a + b")]),
    edit("a.js", []),
    edit("a.js", [change("a + b", "c")], { expectedHash: "000000000000000000000000" }),
    { tool: "edit", args: { path: "a.js", oldText: "a + b", newText: "legacy" } },
    { tool: "edit", args: { path: "a.js", edits: JSON.stringify([change("a + b", "string")]) } },
    { tool: "edit", args: { path: "a.js", edits: change("a + b", "single") } },
    // Input that is not an object, or names no replacement, gets the one message.
    ...[null, 3, "bad", {}, { path: "a.js" }, { path: "a.js", edits: "[]" }, { path: "a.js", edits: "not json" }].map((args) => ({ tool: "edit", args })),
    edit("crlf.txt", [change("beta\ngamma", "BETA\nnew\ngamma")]),
    edit("mixed.txt", [change("two\nthree", "2\n3"), change("four", "4\n")]),
    edit("fancy.txt", [change('He said "hello" - twice.', "She waved.")]),
    edit("fancy.txt", [change("file is café ready", "door is open")]),
    edit("fancy.txt", [change("ile is", "x")]),
    edit("repeat.txt", [change("same", "x")]),
    edit("repeat.txt", [change("aa", "x")]),
    edit("notes.md", [change("opne", "open")]),
    edit("bytes.bin", [change("a", "b")]),
    edit("missing.js", [change("a", "b")]),
    edit("dir", [change("a", "b")]),
  ]);
});

test("edit: diffs of many shapes", async () => {
  // A fixed generator: repeated lines make the tie breaks of the line diff matter.
  let seed = 7;
  const random = (n) => (seed = (seed * 48271) % 2147483647) % n;
  const words = ["a", "b", "{", "}", "", "  return x;"];
  const lines = (n) => Array.from({ length: n }, () => words[random(words.length)]).join("\n") + (random(2) ? "\n" : "");
  const files = {};
  const calls = [];
  for (let i = 0; i < 80; i++) {
    const head = `${lines(random(20))}\n`;
    const tail = `\n${lines(random(20))}`;
    const before = `${head}MARK ${i}${tail}`;
    files[`f${i}`] = before;
    calls.push(edit(`f${i}`, [change(before, `${head}${lines(random(8))}${random(2) ? tail : lines(random(20))}`)]));
  }
  files.wholesale = numbered(400, "old");
  calls.push(edit("wholesale", [change(numbered(400, "old"), numbered(390, "new"))]));
  await same(files, calls);
});

test("ls: order, links, limits and errors", async () => {
  const names = ["b", "A", "a_1", "a-1", "a.1", "Zeta", "éclair", "echo", "10", "9", ".hidden", "_x", "sub/inner"];
  const files = Object.fromEntries(names.map((name) => [name, "x"]));
  files["empty/"] = "";
  await same(files, [ls(), ls({ limit: 3 }), ls({ path: "empty" }), ls({ path: "nope" }), ls({ path: "b" }), ls({ path: "sub" })], {
    setup: (root) => {
      if (windows) return;
      fs.symlinkSync("sub", path.join(root, "dirlink"));
      fs.symlinkSync("nowhere", path.join(root, "broken"));
    },
  });
  await same(Object.fromEntries(Array.from({ length: 400 }, (_, i) => [`${"n".repeat(140)}${i}`, ""])), [ls()]);
});

test("bash: output, status, limits and validation", async () => {
  await same({ "f.txt": "x\n" }, [
    bash("echo out; sleep 0.2; echo err >&2"), bash("true"), bash("printf '%s\\n' 'a\\\\b'"), bash("cat f.txt; exit 3"), bash("printf 'a\\377b'"),
    bash("seq 1 5000"), bash("seq 1 5000", { outputMode: "head-tail" }),
    bash("seq 1 5000", { maxOutputBytes: 300, outputMode: "head-tail" }), bash("seq 1 3000", { maxOutputBytes: 8192 }),
    bash("head -c 70000 /dev/zero | tr '\\0' z"), bash("seq 1 100; exit 1", { maxOutputBytes: 256 }),
    bash("x", { timeout: 0 }), bash("x", { timeout: 9e9 }), bash("x", { maxOutputBytes: 12 }), bash("x", { outputMode: "head" }),
    bash('echo "${PI_SESSION_ID:-unset}"; case "$PATH" in *agent?bin*) echo bin;; esac'),
  ]);
});

test("bash: timeout, abort, signals and left-behind processes", async () => {
  const first = fixtures + 1;
  const within = 8000;
  await same({}, [bash("echo started; (sleep 3; echo late > late.txt) & sleep 30", { timeout: 1 })], { within });
  await same({}, [bash("echo started; sleep 30")], { abortAfterMs: 1000, within });
  await same({}, [bash("sleep 12 & echo done")], { within });
  if (!windows) await same({}, [bash("kill -9 $$")], { within });
  await new Promise((resolve) => setTimeout(resolve, 3000));
  // Each comparison made a fixture for JavaScript and then one for Rust.
  for (let i = first; i <= fixtures; i++) {
    const side = (i - first) % 2 ? "rust" : "javascript";
    assert.ok(!fs.existsSync(path.join(scratch, `f${i}`, "late.txt")), `the ${side} process tree survived`);
  }
});

test("powershell", async () => {
  const calls = [{ tool: "powershell", args: { command: "Write-Output hello" } }];
  if (windows) calls.push({ tool: "powershell", args: { command: "Write-Output ünïcode; exit 4" } });
  await same({}, calls);
});

const installed = (...names) => names.some((name) => spawnSync(name, ["--version"]).status === 0);
const search = installed("rg") && installed("fd", "fdfind");
if (!search && process.env.YP_REQUIRE_SEARCH) throw new Error("rg and fd are required");

const project = {
  ".gitignore": "ignored/\n",
  "ignored/skipped.ts": "needle\n",
  "src/a.ts": "const needle = 1;\nother\nneedle again\n",
  "src/b.spec.ts": "NEEDLE\n",
  "src/deep/c.ts": `${"w".repeat(600)} needle\n`,
  "crlf.txt": "x\r\nneedle\r\ny\r\n",
  ".hidden": "needle\n",
};

test("grep", { skip: !search }, async () => {
  const grep = (pattern, rest) => ({ tool: "grep", args: { pattern, ...rest } });
  await same(project, [
    grep("needle"), grep("needle", { ignoreCase: true, path: "src" }), grep("needle", { glob: "*.txt" }),
    grep("needle", { context: 1 }), grep("again", { path: "src/a.ts" }), grep("n.edle", { literal: true }),
    grep("nothing-here"), grep("("), grep("needle", { path: "nope" }),
  ]);
  const many = { "m.txt": numbered(3000, "needle") };
  await same(many, [grep("needle"), grep("needle", { limit: 3 }), grep("needle", { limit: 3000 })]);
});

test("find", { skip: !search }, async () => {
  const find = (pattern, rest) => ({ tool: "find", args: { pattern, ...rest } });
  // fd walks in parallel, so only the order of its lines may differ.
  const sorted = (result) => ({ ...result, content: result.content?.map((block) => ({ ...block, text: block.text.split("\n").sort() })) });
  await same(project, [
    find("*.ts"), find("**/*.spec.ts"), find("src/**/*.ts"), find("deep"), find("*.none"),
    find("*", { path: "nope" }), find("*", { path: "crlf.txt" }),
  ], { tidy: sorted });
});
