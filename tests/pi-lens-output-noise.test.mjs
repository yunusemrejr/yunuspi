import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const agentRoot = [path.resolve(import.meta.dirname, "../agent"), path.resolve(import.meta.dirname, "../.."), path.resolve(import.meta.dirname, "../../agent")]
  .find((dir) => fs.existsSync(path.join(dir, "extensions/pi-lens/dist/index.js")));

// The helpers are dependency-free; extract them from the shipped bundle.
function load(t) {
  if (!agentRoot) { t.skip("bundled pi-lens dist is unavailable on this host"); return null; }
  const text = fs.readFileSync(path.join(agentRoot, "extensions/pi-lens/dist/index.js"), "utf8");
  const grab = (name) => {
    const start = text.indexOf(`function ${name}(`);
    assert.ok(start >= 0, `${name} must exist in the shipped bundle`);
    const open = text.indexOf(") {", start) + 2;
    let depth = 0;
    for (let i = open; i < text.length; i++) {
      if (text[i] === "{") depth++;
      else if (text[i] === "}" && --depth === 0) return text.slice(start, i + 1);
    }
    throw new Error(`unbalanced ${name}`);
  };
  const hostModule = /var LENS_HOST_MODULE = [^\n]+/.exec(text)?.[0];
  assert.ok(hostModule, "LENS_HOST_MODULE must exist in the shipped bundle");
  const names = ["autofixChangedLines", "lensMissingModule", "lensEnvironmentRepeat"];
  const api = { text };
  new Function("api", `${hostModule}\n${names.map(grab).join("\n")}\n${names.map((name) => `api.${name}=${name};`).join("")}`)(api);
  return api;
}

test("an autofix attaches the current text of the changed lines, not the whole file", (t) => {
  const api = load(t); if (!api) return;
  const body = Array.from({ length: 40 }, (_, i) => `x${i} = ${i}`);
  const before = ["import os", "import bpy", "import math", ...body, "print( x1 )", ""].join("\n");
  const after = ["import math", "import os", "", "import bpy", ...body, "print(x1)", ""].join("\n");
  const excerpt = api.autofixChangedLines(before, after);
  // os and bpy keep their order, so math moves up, a blank line is added and math's old line goes.
  assert.equal(excerpt, "L1:\n 1│import math\nL3:\n 3│\nafter L4: 1 line(s) removed\nL45:\n45│print(x1)");
  assert.ok(!excerpt.includes("x20 = 20"), "unchanged lines are not repeated");
  assert.ok(excerpt.length < 200, `excerpt stays small (${excerpt.length} chars)`);
  assert.equal(api.autofixChangedLines("a\nb\nc", "a\nc"), "after L1: 1 line(s) removed");
  assert.equal(api.autofixChangedLines("same\n", "same\n"), "(no line changed)");
  assert.equal(api.autofixChangedLines(undefined, "x"), undefined, "without the written text the caller falls back");
});

test("missing-package diagnostics are environment facts: host modules never show, others once per session", (t) => {
  const api = load(t); if (!api) return;
  const facts = new Map();
  const ctx = { cwd: "/p", facts: { getSessionFact: (k) => facts.get(k), setSessionFact: (k, v) => facts.set(k, v) } };
  const pyright = (rule, module) => ({ rule, message: `Import "${module}" could not be resolved` });
  assert.equal(api.lensEnvironmentRepeat(pyright("Pyright:reportMissingImports", "bpy"), ctx), true);
  assert.equal(api.lensEnvironmentRepeat(pyright("reportMissingImports", "mathutils.bvhtree"), ctx), true);
  assert.equal(api.lensEnvironmentRepeat(pyright("Pyright:reportMissingImports", "numpy"), ctx), false, "first report shows");
  assert.equal(api.lensEnvironmentRepeat(pyright("reportMissingImports", "numpy"), ctx), true, "the same module from a second source does not");
  const types = { rule: "typescript:7016", message: "Could not find a declaration file for module 'three'. '/x/node_modules/three/build/three.module.js' implicitly has an 'any' type." };
  assert.equal(api.lensEnvironmentRepeat(types, ctx), false);
  assert.equal(api.lensEnvironmentRepeat(types, ctx), true);
  const typo = { rule: "typescript:2307", message: "Cannot find module './Mian' or its corresponding type declarations." };
  assert.equal(api.lensMissingModule(typo), undefined, "a relative import is a code error, never an environment fact");
  assert.equal(api.lensEnvironmentRepeat(typo, ctx), false);
  assert.equal(api.lensEnvironmentRepeat({ rule: "ruff:F401", message: "unused" }, ctx), false);
});

test("pi-lens no longer prints the unchanged-baseline footer and caps autofix attachments", (t) => {
  const api = load(t); if (!api) return;
  assert.ok(!api.text.includes("unchanged baseline, ${"), "the footer template is gone");
  assert.match(api.text, /var AUTOFIX_ATTACHMENT_MAX_BYTES = 6e3;/);
  assert.match(api.text, /const withinPerFileCap = contentBytes <= AUTOFIX_ATTACHMENT_MAX_BYTES;/);
  const rules = path.join(agentRoot, "extensions/pi-lens/rules/ast-grep-rules/rules");
  for (const name of ["unchecked-throwing-call.yml", "unchecked-throwing-call-js.yml", "unchecked-throwing-call-python.yml"]) {
    assert.match(fs.readFileSync(path.join(rules, name), "utf8"), /^severity: warning$/m, `${name} is advisory: wrapping every call conflicts with the swallowed-error check`);
  }
});

test("the per-turn dead-code analysis is opt-in, so edit turns do not pay for it", (t) => {
  if (!agentRoot) { t.skip("bundled pi-lens dist is unavailable on this host"); return; }
  const text = fs.readFileSync(path.join(agentRoot, "extensions/pi-lens/dist/index.js"), "utf8");
  const gate = text.indexOf('process.env.PI_LENS_TURN_END_KNIP !== "on"');
  assert.ok(gate > 0, "turn_end must consult PI_LENS_TURN_END_KNIP");
  const analyze = text.indexOf("knipClient.analyze(cwd, getKnipIgnorePatterns()", gate);
  assert.ok(analyze > gate && analyze - gate < 1200, "the turn-end knip call sits behind that gate");
});

test("a clean file adds nothing to the tool result", (t) => {
  const api = load(t); if (!api) return;
  assert.ok(!api.text.includes("function buildAllClearOutput"), "the all-clear line is gone");
  assert.ok(!/output = buildAllClear/.test(api.text), "a clean pipeline leaves the output empty");
});

// The behaviour tracker is a class inside the bundle's init closure: evaluate it with its constants.
function loadBehavior(t) {
  if (!agentRoot) { t.skip("bundled pi-lens dist is unavailable on this host"); return null; }
  const text = fs.readFileSync(path.join(agentRoot, "extensions/pi-lens/dist/index.js"), "utf8");
  const start = text.indexOf("    WRITE_OPS = ");
  const classAt = text.indexOf("AgentBehaviorClient = class", start);
  assert.ok(start > 0 && classAt > start, "AgentBehaviorClient must exist in the shipped bundle");
  let depth = 0, end = text.indexOf("{", classAt);
  for (let i = end; i < text.length; i++) {
    if (text[i] === "{") depth++;
    else if (text[i] === "}" && --depth === 0) { end = i + 1; break; }
  }
  const detailAt = text.indexOf("function behaviorCallDetail(");
  const detailEnd = detailAt < 0 ? -1 : text.indexOf("\n}\n", detailAt) + 2;
  const api = {};
  new Function("api", `const normalizeMapKey = (p) => p; let WRITE_OPS, READ_OPS, BLIND_WRITE_WINDOW, THRASH_THRESHOLD, THRASH_TIMEOUT_MS, AgentBehaviorClient;
${text.slice(start, end)}
${detailAt >= 0 ? text.slice(detailAt, detailEnd) : ""}
api.Client = AgentBehaviorClient; api.detail = typeof behaviorCallDetail === "function" ? behaviorCallDetail : undefined;`)(api);
  return api;
}

const edit = (oldText, newText) => ({ input: { edits: [{ oldText, newText }] } });
const record = (client, toolName, filePath, call = {}) => client.recordToolCall(toolName, filePath, call).filter((w) => w.type === "thrashing");

test("editing one file three times in a row, each edit a new change, is not thrashing", (t) => {
  const api = loadBehavior(t); if (!api) return;
  const client = new api.Client();
  assert.deepEqual(record(client, "edit", "/p/a.ts", edit("one", "two")), []);
  assert.deepEqual(record(client, "edit", "/p/a.ts", edit("two", "three")), []);
  assert.deepEqual(record(client, "edit", "/p/a.ts", edit("x", "y")), []);
  assert.deepEqual(record(client, "edit", "/p/a.ts", edit("y", "z")), []);
  for (let i = 0; i < 4; i++) assert.deepEqual(record(client, "read", "/p/a.ts", {}), [], "repeated reads and checks that succeed are not thrashing");
});

test("an edit applied, undone and applied again is thrashing", (t) => {
  const api = loadBehavior(t); if (!api) return;
  const client = new api.Client();
  assert.deepEqual(record(client, "edit", "/p/a.ts", edit("a", "b")), []);
  assert.deepEqual(record(client, "edit", "/p/a.ts", edit("b", "a")), []);
  const hit = record(client, "edit", "/p/a.ts", edit("a", "b"));
  assert.equal(hit.length, 1);
  assert.match(hit[0].message, /THRASHING/);
  assert.match(hit[0].message, /undone/);
  assert.deepEqual(record(client, "edit", "/p/a.ts", edit("b", "a")), [], "the history restarts after the warning");
});

test("a whole-file write that alternates between two contents is thrashing", (t) => {
  const api = loadBehavior(t); if (!api) return;
  const client = new api.Client();
  const write = (content) => ({ input: { content } });
  assert.deepEqual(record(client, "write", "/p/a.ts", write("v1")), []);
  assert.deepEqual(record(client, "write", "/p/a.ts", write("v2")), []);
  assert.deepEqual(record(client, "write", "/p/a.ts", write("v1")), []);
  assert.equal(record(client, "write", "/p/a.ts", write("v2")).length, 1);
});

test("the same failing check three times with nothing edited between is thrashing", (t) => {
  const api = loadBehavior(t); if (!api) return;
  const client = new api.Client();
  const fail = (text = "1 failing") => ({ input: { command: "node --test a.test.mjs" }, failed: true, output: text });
  assert.deepEqual(record(client, "bash", undefined, fail()), []);
  assert.deepEqual(record(client, "bash", undefined, fail()), []);
  const hit = record(client, "bash", undefined, fail());
  assert.equal(hit.length, 1);
  assert.match(hit[0].message, /failed 3 times/);
});

test("a failing check that changes, or follows an edit, is progress", (t) => {
  const api = loadBehavior(t); if (!api) return;
  const run = (text) => ({ input: { command: "make test" }, failed: true, output: text });
  let client = new api.Client();
  for (const text of ["3 failing", "2 failing", "1 failing"]) assert.deepEqual(record(client, "bash", undefined, run(text)), []);
  client = new api.Client();
  assert.deepEqual(record(client, "bash", undefined, run("1 failing")), []);
  assert.deepEqual(record(client, "bash", undefined, run("1 failing")), []);
  assert.deepEqual(record(client, "edit", "/p/a.ts", edit("a", "b")), []);
  assert.deepEqual(record(client, "bash", undefined, run("1 failing")), [], "an edit between the runs restarts the count");
  const ok = { input: { command: "make test" }, failed: false, output: "ok" };
  client = new api.Client();
  assert.deepEqual(record(client, "bash", undefined, ok), []);
  assert.deepEqual(record(client, "bash", undefined, ok), []);
  assert.deepEqual(record(client, "bash", undefined, ok), []);
});

test("the tool-result handler describes a call to the tracker from the event", (t) => {
  const api = loadBehavior(t); if (!api) return;
  assert.equal(typeof api.detail, "function", "behaviorCallDetail exists in the shipped bundle");
  const detail = api.detail({ toolName: "bash", input: { command: "ls" }, isError: true, content: [{ type: "text", text: "boom" }, { type: "image" }] });
  assert.deepEqual(detail, { input: { command: "ls" }, failed: true, output: "boom" });
  assert.equal(api.detail({ toolName: "edit", input: {}, content: undefined }).output, "");
});

function loadAdvisories(t, files) {
  if (!agentRoot) { t.skip("bundled pi-lens dist is unavailable on this host"); return null; }
  const text = fs.readFileSync(path.join(agentRoot, "extensions/pi-lens/dist/index.js"), "utf8");
  const grab = (name) => {
    const start = text.indexOf(`function ${name}(`);
    assert.ok(start >= 0, `${name} must exist in the shipped bundle`);
    const open = text.indexOf(") {", start) + 2;
    let depth = 0;
    for (let i = open; i < text.length; i++) {
      if (text[i] === "{") depth++;
      else if (text[i] === "}" && --depth === 0) return text.slice(start, i + 1);
    }
    throw new Error(`unbalanced ${name}`);
  };
  const names = ["lensDiagnosticKey", "lensIsParseError", "lensUnsaid", "formatDiagnostics"];
  const api = {};
  const emoji = /\n    EMOJI = \{[^}]+\};/.exec(text)?.[0].replace("EMOJI =", "const EMOJI =") ?? "const EMOJI = {};";
  new Function("api", "getFileStateHash", `${emoji}\nfunction formatDiagnostic(d) { return "  " + d.message; }\n${names.map(grab).join("\n")}\n${names.map((name) => `api.${name}=${name};`).join("")}`)(api, (file) => files.get(file));
  return api;
}

test("a file that does not parse is an error and is not called an advisory", (t) => {
  const api = loadAdvisories(t, new Map()); if (!api) return;
  const parse = { rule: "typescript:1005", severity: "error", message: "';' expected." };
  assert.equal(api.lensIsParseError(parse), true);
  assert.equal(api.lensIsParseError({ rule: "ruff:E999", severity: "error", message: "SyntaxError: invalid syntax" }), true);
  assert.equal(api.lensIsParseError({ rule: "x", severity: "error", message: "Unexpected token '}'" }), true);
  assert.equal(api.lensIsParseError({ rule: "typescript:2322", severity: "error", message: "Type 'string' is not assignable to type 'number'." }), false);
  assert.equal(api.lensIsParseError({ rule: "typescript:1005", severity: "warning", message: "';' expected." }), false, "only errors");
  const said = api.formatDiagnostics([parse], "parse");
  assert.match(said, /does not parse/);
  assert.ok(!/advisory/.test(said));
});

test("an advisory is said once per file and finding, and again after the file is edited and the finding is still there", (t) => {
  const files = new Map([["/p/a.ts", "h1"]]);
  const api = loadAdvisories(t, files); if (!api) return;
  const store = new Map();
  const ctx = { filePath: "/p/a.ts", facts: { getSessionFact: (k) => store.get(k), setSessionFact: (k, v) => store.set(k, v) } };
  const unused = { rule: "ruff:F401", line: 3, message: "unused import", severity: "error" };
  const other = { rule: "ruff:F841", line: 9, message: "unused variable", severity: "error" };
  assert.deepEqual(api.lensUnsaid([unused], ctx), [unused]);
  assert.deepEqual(api.lensUnsaid([unused], ctx), [], "same file, same finding: not repeated");
  assert.deepEqual(api.lensUnsaid([unused, other], ctx), [other], "a new finding is said");
  assert.deepEqual(api.lensUnsaid([unused, other], ctx), []);
  files.set("/p/a.ts", "h2");
  assert.deepEqual(api.lensUnsaid([unused], ctx), [unused], "edited and still there: said again");
});
