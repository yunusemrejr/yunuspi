import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
const template = path.resolve(import.meta.dirname, "..");
const agent = [path.join(template, "agent"), path.resolve(template, "..")].find(
 (p) => fs.existsSync(path.join(p, "extensions/lib/tool-discovery.ts")),
);
const { registerToolDiscovery } = await import(
 pathToFileURL(path.join(agent, "extensions/lib/tool-discovery.ts"))
);
// Lexical pins below stay hermetic: Jev re-ranking needs ambient network and
// is covered by the dedicated mocked test at the end of this file.
process.env.PI_JEV = "off";
process.env.PI_NEEDLE = "off";
function fixture(extraTools = [], { drop = [] } = {}) {
 const hooks = {}, events = {},
  entries = [],
  defs = new Map();
 let active = [
   "read",
   "bash",
   "subagent",
   "quality_review",
   "session_self",
   "project_report",
   "browser_session",
   "http_request",
   "bg_run",
   ...extraTools.map((tool) => tool.name),
  ],
  executed = 0;
 const catalog = active.map(
  (name) =>
   extraTools.find((tool) => tool.name === name) ?? {
    name,
    description:
     name === "browser_session"
      ? "Browser navigation screenshot interaction"
      : name.replaceAll("_", " "),
    parameters: { type: "object", properties: {} },
   },
 );
 const commands = [
  {
   name: "inspect",
   description: "Inspect a source file",
   source: "extension",
   sourceInfo: {
    path: "/extensions/inspect.ts",
    scope: "user",
    source: "top-level",
    origin: "top-level",
   },
  },
  {
   name: "plan",
   description: "Plan a change",
   source: "prompt",
   sourceInfo: {
    path: "/prompts/plan.md",
    scope: "project",
    source: "top-level",
    origin: "top-level",
   },
  },
  {
   name: "skill:frontend",
   description: "Frontend workflow",
   source: "skill",
   sourceInfo: {
    path: "/skills/frontend/SKILL.md",
    scope: "user",
    source: "package",
    origin: "package",
   },
  },
 ];
 const ctx = {
  cwd: "/workspace",
  sessionManager: { getSessionId: () => "session-a", getBranch: () => entries },
 };
 const api = {
  events: {on: (name, fn) => events[name] = fn},
  on: (name, fn) => {
   hooks[name] = fn;
  },
  getAllTools: () => catalog,
  getActiveTools: () => active,
  getCommands: () => commands.slice(),
  setActiveTools: (names) => {
   active = names.filter((name) => !drop.includes(name));
  },
  appendEntry: (customType, data) =>
   entries.push({ type: "custom", customType, data }),
  registerTool: (def) => {
   defs.set(def.name, def);
   catalog.push(def);
   active.push(def.name);
  },
  executeTool: () => {
   executed++;
  },
 };
 registerToolDiscovery(api);
 hooks.session_start?.({}, ctx);
 return {
  hooks,
  events,
  entries,
  defs,
  api,
  ctx,
  catalog,
  active: () => active,
  executed: () => executed,
  call: (input) =>
   defs.get("tool_search").execute("id", input, undefined, undefined, ctx),
 };
}
test("startup retains essential operations and loads specialized schemas only on discovery", async () => {
 const f = fixture();
 assert.ok(
  f.active().includes("subagent") && f.active().includes("quality_review"),
 );
 assert.ok(!f.active().includes("browser_session"));
 const result = await f.call({
  query: "browser screenshot",
  limit: 1,
  enable: true,
 });
 assert.deepEqual(
  result.details.tools.map((t) => t.name),
  ["browser_session"],
 );
 assert.ok(
  !f.active().includes("browser_session"),
  "activation stages without swapping the mid-turn wire",
 );
 assert.equal(f.executed(), 0);
 assert.equal(f.entries.length, 1);
 f.hooks.before_agent_start();
 assert.ok(
  f.active().includes("browser_session"),
  "staged schemas join the wire at the run boundary",
 );
 await f.call({ names: ["browser_session"] });
 assert.equal(f.entries.length, 1, "repeat discovery adds no receipts");
});
test("unknown names cannot broaden authority, and external selection changes are respected", async () => {
 const f = fixture();
 const before = f.active().slice();
 assert.equal(
  (await f.call({ names: ["not_registered", "http_request"] })).isError,
  true,
 );
 assert.deepEqual(f.active(), before);
 f.api.setActiveTools(["read", "tool_search"]);
 assert.equal((await f.call({ names: ["http_request"] })).isError, true);
 assert.deepEqual(f.active(), ["read", "tool_search"]);
});
test("tools registered after startup do not lock activation for the session", async () => {
 const f = fixture();
 // The host auto-activates a post-bind registration (the subagent supervisor
 // registers on session_start); discovery adopts it as discoverable.
 f.api.registerTool({ name: "subagent_supervisor", description: "Answer child requests", parameters: { type: "object" } });
 const result = await f.call({ names: ["http_request"] });
 assert.notEqual(result.isError, true, JSON.stringify(result.details));
 f.hooks.before_agent_start();
 assert.ok(f.active().includes("http_request"));
 assert.ok(!f.active().includes("subagent_supervisor"), "late tools stay lazily discoverable");
 assert.notEqual((await f.call({ names: ["subagent_supervisor"] })).isError, true);
 f.hooks.turn_end();
 assert.ok(f.active().includes("subagent_supervisor"));
});
test("another owner enabling a registered tool keeps it and leaves activation available", async () => {
 const f = fixture();
 // /goal before 0.32 and Pi Lens's activation tool widen the wire directly.
 f.api.setActiveTools([...f.active(), "browser_session"]);
 const result = await f.call({ names: ["http_request"] });
 assert.notEqual(result.isError, true, JSON.stringify(result.details));
 f.hooks.before_agent_start();
 assert.ok(f.active().includes("http_request"));
 assert.ok(f.active().includes("browser_session"), "the other owner's choice stays on the wire");
 f.api.setActiveTools(f.active().filter(name => name !== "read" && name !== "http_request"));
 const narrowed = await f.call({ names: ["http_request"] });
 assert.equal(narrowed.isError, true);
 assert.match(narrowed.details.error, /externally owned/, "narrowing a registered tool still fails closed");
 assert.deepEqual(narrowed.details.drift.removed.sort(), ["http_request", "read"]);
});
test("a call to a registered but undiscovered tool stages it for the retry", () => {
 const f = fixture();
 assert.ok(!f.active().includes("http_request"));
 f.hooks.turn_end({ toolResults: [{ toolName: "http_request", isError: true, content: [{ type: "text", text: "Tool http_request not found" }] }] }, f.ctx);
 assert.ok(f.active().includes("http_request"));
 f.hooks.turn_end({ toolResults: [{ toolName: "not_registered", isError: true, content: [{ type: "text", text: "Tool not_registered not found" }] }] }, f.ctx);
 assert.ok(!f.active().includes("not_registered"), "unknown names never broaden authority");
});
test("activation receipts restore on resume and separate session switches retain discovery", async () => {
 const f = fixture();
 await f.call({ names: ["http_request"] });
 f.hooks.session_start({}, f.ctx);
 assert.ok(f.active().includes("http_request"));
 const other = {
  ...f.ctx,
  sessionManager: { getSessionId: () => "session-b", getBranch: () => [] },
 };
 f.hooks.session_start({}, other);
 assert.ok(!f.active().includes("http_request"));
 const result = await f.defs
  .get("tool_search")
  .execute("id", { names: ["http_request"] }, undefined, undefined, other);
 assert.equal(result.isError, undefined);
 f.hooks.before_agent_start();
 assert.ok(
  f.active().includes("http_request"),
  "switch does not lose original hidden catalog",
 );
});
test("explicitly selecting an already-active tool pins it beyond recent-use restoration", async () => {
 const f = fixture();
 f.entries.push({ type: "message", message: { role: "toolResult", toolName: "browser_session" } });
 f.hooks.session_start({}, f.ctx);
 const active = f.active();
 assert.ok(active.includes("browser_session"));

 await f.call({ names: ["browser_session"], enable: false });
 assert.equal(f.entries.length, 1);
 for (const input of [
  { names: ["browser_session"] },
  { kind: "capabilities", id: "web-and-media", enable: true },
 ]) {
  assert.equal((await f.call(input)).isError, undefined);
  f.hooks.turn_end();
  assert.equal(f.active(), active, "pinning an active tool preserves the provider tool list");
 }
 f.entries.push(...Array.from({ length: 13 }, () => ({ type: "message", message: { role: "user" } })));
 f.hooks.session_start({}, f.ctx);
 assert.ok(f.active().includes("browser_session"), "explicit selection survives when the tool result ages out");
 assert.deepEqual(f.entries.filter(entry => entry.customType === "harness-tool-activation-v1"), [
  { type: "custom", customType: "harness-tool-activation-v1", data: { names: ["browser_session"] } },
 ]);
});
test("capability selection retries an activation receipt that failed to append", async () => {
 const f = fixture();
 f.api.setActiveTools([...f.active(), "browser_session"]);
 const append = f.api.appendEntry;
 let attempts = 0;
 f.api.appendEntry = (customType, data) => {
  if (++attempts === 1) throw new Error("injected append failure");
  append(customType, data);
 };
 const input = { kind: "capabilities", id: "web-and-media", enable: true };
 for (let repeat = 0; repeat < 3; repeat++) {
  const result = await f.call(input);
  assert.equal(result.isError, undefined);
  assert.deepEqual(result.details.staged, []);
 }
 assert.equal(attempts, 2);
 f.hooks.session_start({}, f.ctx);
 assert.ok(f.active().includes("browser_session"));
 assert.equal(f.entries.length, 1);
});
test("pinning on another branch records a receipt even while the tool remains on the wire", async () => {
 const f = fixture();
 await f.call({ names: ["http_request"] });
 f.hooks.turn_end();
 const active = f.active();
 assert.ok(active.includes("http_request"));

 // Navigate to the common ancestor, before the previous branch's pin.
 f.hooks.session_before_tree({}, f.ctx);
 f.entries.length = 0;
 f.hooks.session_tree({}, f.ctx);
 assert.equal(f.active(), active);
 await f.call({ names: ["http_request"] });

 f.hooks.session_start({}, f.ctx);
 assert.ok(f.active().includes("http_request"));
 assert.equal(f.entries.length, 1);
});
test("child sessions and explicit opt-out preserve their original tool selection", () => {
 const oldChild = process.env.PI_SUBAGENT_CHILD,
  oldMode = process.env.PI_TOOL_DISCOVERY;
 try {
  process.env.PI_SUBAGENT_CHILD = "1";
  let f = fixture();
  assert.ok(f.active().includes("browser_session"));
  assert.equal(f.defs.size, 0);
  delete process.env.PI_SUBAGENT_CHILD;
  process.env.PI_TOOL_DISCOVERY = "off";
  f = fixture();
  assert.ok(f.active().includes("browser_session"));
  assert.equal(f.defs.size, 0);
 } finally {
  if (oldChild === undefined) delete process.env.PI_SUBAGENT_CHILD;
  else process.env.PI_SUBAGENT_CHILD = oldChild;
  if (oldMode === undefined) delete process.env.PI_TOOL_DISCOVERY;
  else process.env.PI_TOOL_DISCOVERY = oldMode;
 }
});
test("skill projection removes only the configured SDK catalog and keeps user instructions", async () => {
 const { compactSkillCatalog, skillCatalogProjectionMiss } = await import(
  pathToFileURL(path.join(agent, "extensions/lib/tool-discovery.ts"))
 );
 const skill = {
  name: "voxel-art",
  description: "Compose voxel scenes",
  filePath: "/skills/voxel-art/SKILL.md",
 };
 const block =
  "<available_skills>\n  <skill>\n    <name>voxel-art</name>\n    <description>Compose voxel scenes</description>\n    <location>/skills/voxel-art/SKILL.md</location>\n  </skill>\n</available_skills>";
 const event = {
  systemPrompt:
   "Keep the user requirement.\n" + block + "\nPreserve project conventions.",
  systemPromptOptions: { skills: [skill] },
 };
 const projected = compactSkillCatalog(event, ["skill_review"]);
 assert.ok(
  projected.startsWith("Keep the user requirement.") &&
   projected.endsWith("Preserve project conventions."),
 );
 assert.ok(projected.includes('action:"search"'));
 assert.ok(!projected.includes("<available_skills>"));
 assert.equal(
  compactSkillCatalog(event, ["read"]),
  undefined,
  "no projection when discovery is unavailable",
 );
 assert.equal(
  compactSkillCatalog(
   {
    ...event,
    systemPromptOptions: {
     skills: [{ ...skill, description: "Different registered evidence" }],
    },
   },
   ["skill_review"],
  ),
  undefined,
  "custom catalogs are not rewritten",
 );
 assert.equal(
  compactSkillCatalog(
   { ...event, systemPrompt: event.systemPrompt + "\n" + block },
   ["skill_review"],
  ),
  undefined,
  "ambiguous duplicates are preserved",
 );
 assert.equal(skillCatalogProjectionMiss(event, ["skill_review"]), null);
 assert.equal(
  skillCatalogProjectionMiss(
   {
    ...event,
    systemPromptOptions: {
     skills: [{ ...skill, description: "Different registered evidence" }],
    },
   },
   ["skill_review"],
  ),
  "block-not-exact",
  "a foreign block is reported, never rewritten",
 );
 assert.equal(
  skillCatalogProjectionMiss(
   { ...event, systemPrompt: event.systemPrompt + "\n" + block },
   ["skill_review"],
  ),
  "duplicate-blocks",
 );
 assert.equal(skillCatalogProjectionMiss(event, ["read"]), null);
 const oldChild = process.env.PI_SUBAGENT_CHILD;
 try {
  process.env.PI_SUBAGENT_CHILD = "1";
  const childProjected = compactSkillCatalog(event, ["read"]);
  assert.ok(childProjected, "subagent children compact skill catalog even without skill_review");
  assert.ok(!childProjected.includes("<available_skills>"));
  assert.match(childProjected, /managed by parent session/);
 } finally {
  if (oldChild === undefined) delete process.env.PI_SUBAGENT_CHILD;
  else process.env.PI_SUBAGENT_CHILD = oldChild;
 }
});

test("group browsing and query previews do not expose schemas until a specific activation", async () => {
 const f = fixture(),
  before = f.active().slice();
 const overview = await f.call({});
 assert.ok(overview.details.groups.length > 0);
 assert.ok(!JSON.stringify(overview.details).includes("parameters"));
 const group = overview.details.groups[0].id;
 const page = await f.call({ group, limit: 1 });
 assert.ok(page.details.tools.length <= 1);
 const preview = await f.call({ query: "browser screenshot" });
 assert.equal(preview.details.tools[0].name, "browser_session");
 assert.equal(preview.details.tools[0].active, false);
 assert.deepEqual(f.active(), before);
 assert.equal(f.entries.length, 0);
 await f.call({ names: ["browser_session"] });
 assert.ok(
  !f.active().includes("browser_session"),
  "names activation stages without swapping the mid-turn wire",
 );
 f.hooks.before_agent_start();
 assert.ok(f.active().includes("browser_session"));
 assert.equal(f.executed(), 0);
 assert.equal((await f.call({ group: "not-real" })).isError, true);
});
test("default overview points to live command metadata and command pages stay bounded", async () => {
 const f = fixture();
 const overview = await f.call({});
 assert.deepEqual(
  overview.details.commands.sources.map((group) => group.id),
  ["extension", "prompt", "skill"],
 );
 assert.match(overview.details.next, /kind:"capabilities"/);
 const page = await f.call({
  kind: "commands",
  query: "workflow",
  limit: 1,
  detail: true,
 });
 assert.deepEqual(
  page.details.commands.map((command) => command.name),
  ["skill:frontend"],
 );
 assert.equal(page.details.commands[0].source, "skill");
 assert.equal(
  page.details.commands[0].sourceInfo.path,
  "/skills/frontend/SKILL.md",
 );
 assert.equal(page.details.note.includes("executed"), true);
 assert.deepEqual(f.active(), [
  "read",
  "bash",
  "subagent",
  "quality_review",
  "session_self",
  "project_report",
  "bg_run",
  "tool_search",
 ]);
 const source = await f.call({
  kind: "commands",
  group: "extension",
  limit: 1,
 });
 assert.deepEqual(
  source.details.commands.map((command) => command.name),
  ["inspect"],
 );
 assert.equal(
  (await f.call({ kind: "commands", id: "missing" })).isError,
  true,
 );
 assert.equal(
  (await f.call({ kind: "commands", names: ["inspect"] })).isError,
  true,
 );
});
test("capability index pages are bounded, source-backed on detail, and expose live tool status", async () => {
 const f = fixture();
 const page = await f.call({ kind: "capabilities", limit: 2 });
 assert.ok(page.details.capabilities.length <= 2);
 assert.ok(page.details.groups.length > 0);
 assert.ok(
  page.details.capabilities.every((capability) =>
   Array.isArray(capability.toolAvailability),
  ),
 );
 assert.equal(page.details.nextOffset, 2);
 const next = await f.call({ kind: "capabilities", offset: page.details.nextOffset, limit: 2 });
 const catalog = [...page.details.capabilities, ...next.details.capabilities].find(item => item.id === "tool-catalog");
 assert.ok(catalog, "the tool catalog is reachable through bounded discovery pages");
 assert.equal(
  catalog.toolAvailability[0].name,
  "tool_search",
 );
 assert.equal(catalog.toolAvailability[0].available, true);
 assert.equal(catalog.toolAvailability[0].active, true);
 assert.deepEqual(catalog.inspect, {
  kind: "capabilities",
  id: "tool-catalog",
 });
 assert.equal(
  catalog.options,
  undefined,
  "summary pages omit empty detail fields",
 );
 const detail = await f.call({ kind: "capabilities", id: "tool-catalog" });
 assert.equal(detail.details.capability.id, "tool-catalog");
 assert.ok(
  detail.details.capability.sourceFiles.some((file) =>
   file.endsWith(`${path.sep}${path.join("agent", "extensions", "lib", "tool-discovery.ts")}`),
  ),
 );
 assert.ok(
  detail.details.capability.doc.endsWith(`${path.sep}${path.join("docs", "GUIDANCE-AND-DIAGNOSTICS.md")}`),
 );
 const searched = await f.call({
  kind: "capabilities",
  query: "background",
  limit: 1,
 });
 assert.ok(searched.details.capabilities.length <= 1);
 assert.equal(
  (await f.call({ kind: "capabilities", group: "not-real" })).isError,
  true,
 );
 assert.equal(
  (await f.call({ kind: "capabilities", id: "not-real" })).isError,
  true,
 );
 assert.equal(
  (await f.call({ kind: "capabilities", names: ["browser_session"] })).isError,
  true,
 );
 assert.equal(f.executed(), 0);
});
test("read-only discovery follows the current active set after external or explicit selection", async () => {
 const f = fixture();
 f.api.setActiveTools(["read", "tool_search"]);
 const preview = await f.call({ query: "browser screenshot", limit: 1 });
 assert.equal(preview.isError, undefined);
 assert.deepEqual(preview.details.tools, []);
 assert.equal(
  (await f.call({ kind: "commands", query: "inspect" })).isError,
  undefined,
 );
 assert.equal(
  (await f.call({ kind: "capabilities", id: "tool-catalog" })).isError,
  undefined,
 );
 assert.equal(
  (await f.call({ names: ["http_request"], enable: false })).isError,
  true,
 );
 assert.deepEqual(f.active(), ["read", "tool_search"]);
 const oldArgv = process.argv;
 try {
  process.argv = [...oldArgv, "--tools=read,tool_search"];
  const restricted = fixture();
  restricted.api.setActiveTools(["read", "tool_search"]);
  assert.equal(
   (await restricted.call({ kind: "commands", query: "inspect" })).isError,
   undefined,
  );
  assert.equal(
   (
    await restricted.call({
     kind: "capabilities",
     query: "background",
     limit: 1,
    })
   ).isError,
   undefined,
  );
  assert.deepEqual(
   (await restricted.call({ query: "browser screenshot" })).details.tools,
   [],
  );
  assert.equal(
   (await restricted.call({ names: ["browser_session"] })).isError,
   true,
  );
  assert.deepEqual(restricted.active(), ["read", "tool_search"]);
 } finally {
  process.argv = oldArgv;
 }
});
test("discovery shortcuts reach local ML and SLM metadata without starting inference or activating tools", async () => {
 const f = fixture(),
  before = f.active().slice();
 const overview = await f.call({});
 const entry = overview.details.shortcuts.localAI;
 assert.equal(entry.tool, "tool_search");
 const detail = await f.call(entry.arguments);
 assert.equal(detail.details.capability.id, "local-intelligence");
 assert.match(detail.details.capability.summary, /optional Kompress SLM/);
 assert.ok(
  detail.details.capability.sourceFiles.every((file) => fs.existsSync(file)),
 );
 const searched = await f.call({ kind: "capabilities", query: "SLM" });
 assert.ok(
  searched.details.capabilities.some((row) => row.id === "local-intelligence"),
 );
 assert.deepEqual(f.active(), before);
 assert.equal(f.executed(), 0);
});

test("tool pages accept safe offsets beyond the old thousand item cap", async () => {
 const extra = Array.from({ length: 1105 }, (_, i) => ({
  name: `special_${String(i).padStart(4, "0")}`,
  description: "A searchable special capability",
  parameters: { type: "object", properties: {} },
 }));
 const f = fixture(extra);
 const page = await f.call({ query: "special", limit: 1, offset: 1104 });
 assert.deepEqual(
  page.details.tools.map((tool) => tool.name),
  ["special_1104"],
 );
 assert.equal(page.details.offset, 1104);
 assert.equal(page.details.remaining, 0);
});

test("explicit tool search uses domain words without incidental substring matches", async () => {
 const f = fixture([
  { name: "api_probe", description: "Inspect request contracts." },
  { name: "capital_report", description: "Capital investments and financing." },
  {
   name: "session_coordinate",
   description: "Inspect peer sessions and coordination in this workspace.",
  },
 ]);
 const api = await f.call({ query: "API", limit: 8 });
 assert.deepEqual(
  api.details.tools.map((tool) => tool.name),
  ["api_probe"],
 );
 const peers = await f.call({
  query: "session sibling coordination board peer",
  limit: 1,
 });
 assert.equal(peers.details.tools[0].name, "session_coordinate");
 assert.equal(f.entries.length, 0, "ranking changes no tool exposure");
});
test("resume retains authorized activation receipts and bounds only inferred recent use", async () => {
 const { restoredToolNames } = await import(
  pathToFileURL(path.join(agent, "extensions/lib/tool-discovery.ts"))
 );
 const names = Array.from({ length: 40 }, (_, i) => "special_" + i),
  allowed = new Set(names);
 const receipt = {
  type: "custom",
  customType: "harness-tool-activation-v1",
  data: { names },
 };
 assert.equal(restoredToolNames([receipt], allowed).size, 40);
 const conversation = Array.from({ length: 13 }, () => ({
  type: "message",
  message: { role: "user", content: "Next task" },
 }));
 assert.equal(restoredToolNames([receipt, ...conversation], allowed).size, 40);
 assert.equal(restoredToolNames([receipt, ...Array(2100).fill(conversation[0])], allowed).size, 40);
 assert.deepEqual([...restoredToolNames([receipt], new Set([names[0]]))], [names[0]], "revoked names stay unavailable");
 assert.equal(restoredToolNames(conversation, allowed).size, 0, "a different branch does not inherit the selection");
 const calls = {
  type: "message",
  message: {
   role: "assistant",
   content: names
    .slice(0, 8)
    .map((name, i) => ({ type: "toolCall", name, id: String(i) })),
  },
 };
 const result = {
  type: "message",
  message: { role: "toolResult", toolCallId: "0", toolName: names[0] },
 };
 assert.equal(
  restoredToolNames([calls, ...conversation], allowed).size,
  0,
  "abandoned calls before newer user turns do not pin schemas",
 );
 const restored = restoredToolNames([...conversation, calls, result], allowed);
 assert.equal(
  restored.size,
  8,
  "recent completed tool plus all seven outstanding calls survive the soft schema cap",
 );
 assert.ok(restored.has(names[0]));
 assert.ok(restored.has(names[7]));
});

test("jev rerank reorders ambiguous matches with a ledger mark", async () => {
 const { configureJevClient, resetJevClient, JEV_LATEST_VERSIONED } = await import(
  pathToFileURL(path.join(agent, "extensions/lib/jev-client.ts"))
 );
 const seen = [];
 resetJevClient();
 configureJevClient({
  fetchImpl: async (url, opts) => {
   if (String(url).includes("/api/v1/models"))
    return { ok: true, status: 200, json: async () => ({ data: [] }), text: async () => "" };
   seen.push(JSON.parse(opts.body).model);
   return {
    ok: true,
    status: 200,
    json: async () => ({
     answers: {
      rank: { type: "choice", choice: "bravo_tool", probabilities: { bravo_tool: 0.9, alpha_tool: 0.1 }, confidence: 0.85 },
      exists: { type: "noul", noul: 0.95 },
     },
    }),
    text: async () => "",
   };
  },
 });
 const previousKey = process.env.OPENROUTER_API_KEY;
 process.env.OPENROUTER_API_KEY = "sk-or-test";
 delete process.env.PI_JEV;
 try {
  const f = fixture([
   { name: "alpha_tool", description: "Handle fruit inventory." },
   { name: "bravo_tool", description: "Handle fruit exports." },
  ]);
  const page = await f.call({ query: "fruit", limit: 8 });
  const names = page.details.tools.map((tool) => tool.name);
  assert.ok(names.includes("alpha_tool") && names.includes("bravo_tool"));
  assert.ok(names.indexOf("bravo_tool") < names.indexOf("alpha_tool"), "jev order wins");
  assert.equal(seen[0], JEV_LATEST_VERSIONED);
  assert.match(page.details.jev.mark, /successfully routed with Jev/);
  assert.equal(page.details.jev.top, "bravo_tool");
  assert.ok(f.entries.some((entry) => entry.customType === "jev-usage-v1"), "ledger entry appended");
 } finally {
  process.env.PI_JEV = "off";
  if (previousKey === undefined) delete process.env.OPENROUTER_API_KEY;
  else process.env.OPENROUTER_API_KEY = previousKey;
  resetJevClient();
 }
});

test('activation reaches the next model turn of the same request and respects a late restriction', async () => {
 const f = fixture();
 await f.call({names:['browser_session']});
 assert.ok(!f.active().includes('browser_session'));
 f.hooks.turn_end();
 assert.ok(f.active().includes('browser_session'));
 const g = fixture();
 await g.call({names:['browser_session']});
 g.api.setActiveTools(['read','tool_search']);
 assert.equal((await g.call({names:['http_request']})).isError,true);
 g.hooks.turn_end();
 assert.deepEqual(g.active(),['read','tool_search']);
});

test('a delayed rerank cannot activate old tools after a session switch',async()=>{
 const {configureJevClient,resetJevClient}=await import(pathToFileURL(path.join(agent,'extensions/lib/jev-client.ts')));
 let release, entered, transportSignal;
 const started=new Promise(resolve=>entered=resolve);
 const oldKey=process.env.OPENROUTER_API_KEY;
 process.env.OPENROUTER_API_KEY='TEST_JEV_DISCOVERY';
 delete process.env.PI_JEV;
 resetJevClient();
 configureJevClient({fetchImpl:async(_url,options)=>{transportSignal=options.signal;entered();return new Promise(resolve=>release=resolve);}});
 try {
  const f=fixture([{name:'alpha_tool',description:'fruit inventory'},{name:'bravo_tool',description:'fruit exports'}]);
  const work=f.call({query:'fruit',enable:true});
  await started;
  f.hooks.session_before_switch();
  assert.equal(transportSignal.aborted,true);
  release({ok:true,json:async()=>({answers:{rank:{type:'choice',choice:'bravo_tool',probabilities:{bravo_tool:.9,alpha_tool:.1}},exists:{type:'noul',noul:.9}}})});
  const result=await work;
  assert.equal(result.isError,true);
  f.hooks.turn_end();
  assert.ok(!f.active().includes('bravo_tool'));
  assert.ok(!f.entries.some(e=>e.customType==='harness-tool-activation-v1'));
  // The abandoned request was sent, so the ledger may note it; it is no answer and no priced call.
  assert.ok(f.entries.filter(e=>e.customType==='jev-usage-v1').every(e=>e.data.outcome==='cancelled'&&e.data.inputTokens===0&&e.data.costUsd===undefined));
 }finally{process.env.PI_JEV='off';if(oldKey===undefined)delete process.env.OPENROUTER_API_KEY;else process.env.OPENROUTER_API_KEY=oldKey;resetJevClient();configureJevClient({fetchImpl:(...args)=>globalThis.fetch(...args)});}
});

test('direct schemas shrink without dropping checks, explicit choices or host restrictions', async () => {
 const {CORE_TOOLS,DIRECT_CORE_TOOLS}=await import(pathToFileURL(path.join(agent,'extensions/lib/tool-discovery.ts')));
 const f=fixture([...CORE_TOOLS].map(name=>({name,description:name,parameters:{type:'object'}})));
 f.hooks.before_agent_start({prompt:'Correct teh to the in README.md. One-line typo.'}, f.ctx);
 assert.ok(f.active().length < CORE_TOOLS.size);
 for(const name of DIRECT_CORE_TOOLS)assert.ok(f.active().includes(name),name);
 assert.ok(f.active().includes('todo'),'a short task can create its plan without a not-found retry');
 assert.ok(!f.active().includes('subagent'));
 await f.call({names:['subagent'],enable:true});f.hooks.turn_end();
 f.events['adaptive-pipeline-selection']({sessionManager:f.ctx.sessionManager,tier:'direct',names:[],beforeStart:true});
 assert.ok(f.active().includes('subagent'),'explicit discovery survives simplification');
 f.hooks.session_start({},f.ctx);
 f.hooks.before_agent_start({prompt:'Correct teh to the in README.md. One-line typo.'},f.ctx);
 assert.ok(f.active().includes('subagent'),'an explicitly selected core schema survives a direct task after resume');
 f.events['adaptive-pipeline-selection']({sessionManager:f.ctx.sessionManager,tier:'complex',names:[],beforeStart:true});
 assert.ok(f.active().includes('todo'),'observed escalation restores proportionate tools');
 f.hooks.tool_call({toolName:'todo'},f.ctx);
 f.events['adaptive-pipeline-selection']({sessionManager:f.ctx.sessionManager,tier:'direct',names:[],beforeStart:true});
 assert.ok(f.active().includes('todo'),'a used coordination tool survives a mechanical todo');
 f.api.setActiveTools(['read','tool_search']);
 f.events['adaptive-pipeline-selection']({sessionManager:f.ctx.sessionManager,tier:'critical',names:[],beforeStart:true});
 assert.deepEqual(f.active(),['read','tool_search'],'schema routing never expands a host restriction');
});

test('a goal kickoff stages the whole core wire even at the direct tier', async () => {
 const {CORE_TOOLS}=await import(pathToFileURL(path.join(agent,'extensions/lib/tool-discovery.ts')));
 const kickoff='[goal-tracked g1] Goal: Correct the typo in README.md.\n\nAcceptance criteria (refine with goal({action:"criteria", items:[…]}) if they miss something; keep it to what the user asked):\n- a1: typo corrected\n\nWork autonomously until all are verified with evidence.';
 const goal=fixture([...CORE_TOOLS].map(name=>({name,description:name,parameters:{type:'object'}})));
 goal.hooks.before_agent_start({prompt:kickoff}, goal.ctx);
 assert.ok(goal.active().includes('subagent'),'a goal is the long work where delegation pays');
 const plain=fixture([...CORE_TOOLS].map(name=>({name,description:name,parameters:{type:'object'}})));
 plain.hooks.before_agent_start({prompt:'Correct teh to the in README.md. One-line typo.'}, plain.ctx);
 assert.ok(!plain.active().includes('subagent'),'a plain direct message still gets the direct wire');
});

test('an authored goal kickoff keeps the whole core wire although routing sees only the user\'s words', async () => {
 const {CORE_TOOLS}=await import(pathToFileURL(path.join(agent,'extensions/lib/tool-discovery.ts')));
 const words='Correct the typo in README.md.';
 const kickoff=`[goal-tracked g1] Goal: ${words}\n\nAcceptance criteria:\n- a1: typo corrected\n\nWork autonomously until all are verified with evidence.`;
 const make=()=>fixture([...CORE_TOOLS].map(name=>({name,description:name,parameters:{type:'object'}})));
 // /goal sends the kickoff as the user's own input: handlers get the delivered text and, as originalText, the bare words.
 const goal=make();
 goal.hooks.input({source:'interactive',text:kickoff,originalText:words,requestId:'r1'}, goal.ctx);
 goal.hooks.before_agent_start({prompt:kickoff}, goal.ctx);
 goal.events['adaptive-pipeline-selection']({sessionManager:goal.ctx.sessionManager,tier:'direct',task:words,names:[],beforeStart:true,scope:'task'});
 assert.ok(goal.active().includes('subagent'),'the first request of a goal carries subagent');
 // the same words typed by hand are a direct task and get the direct wire
 const typed=make();
 typed.hooks.input({source:'interactive',text:words,requestId:'r1'}, typed.ctx);
 typed.hooks.before_agent_start({prompt:words}, typed.ctx);
 typed.events['adaptive-pipeline-selection']({sessionManager:typed.ctx.sessionManager,tier:'direct',task:words,names:[],beforeStart:true,scope:'task'});
 assert.ok(!typed.active().includes('subagent'));
 // a later plain message is not part of the goal run
 goal.hooks.input({source:'interactive',text:words,requestId:'r2'}, goal.ctx);
 goal.hooks.before_agent_start({prompt:words}, goal.ctx);
 goal.events['adaptive-pipeline-selection']({sessionManager:goal.ctx.sessionManager,tier:'direct',task:words,names:[],beforeStart:true,scope:'task'});
 goal.hooks.turn_end({toolResults:[]},goal.ctx);
 assert.ok(!goal.active().includes('subagent'),'the goal marker belongs to its own run only');
});

test('a warm cached prefix keeps the wire: it never shrinks, and tier upgrades wait for the model to ask', async () => {
 const {CORE_TOOLS,DIRECT_CORE_TOOLS}=await import(pathToFileURL(path.join(agent,'extensions/lib/tool-discovery.ts')));
 const model={provider:'deepseek',id:'deepseek-flash',cost:{input:0.3,output:1.2,cacheRead:0.006,cacheWrite:0}};
 const warm=(f,tokens=120000)=>f.entries.push({type:'message',message:{role:'assistant',timestamp:Date.now()-2000,usage:{input:2000,cacheRead:tokens,cacheWrite:0}}});
 const make=()=>{const f=fixture([...CORE_TOOLS].map(name=>({name,description:name,parameters:{type:'object'}})));f.ctx.model=model;return f;};
 // direct start, then a 120k-token warm prefix: a complex follow-up must not widen the wire
 const grow=make();
 grow.hooks.before_agent_start({prompt:'Correct teh to the in README.md. One-line typo.'}, grow.ctx);
 const started=[...grow.active()].sort();
 assert.ok(!started.includes('subagent'));
 warm(grow);grow.hooks.turn_end({toolResults:[]},grow.ctx);
 grow.events['adaptive-pipeline-selection']({sessionManager:grow.ctx.sessionManager,tier:'complex',names:[],beforeStart:true});
 grow.hooks.turn_end({toolResults:[]},grow.ctx);
 assert.deepEqual([...grow.active()].sort(),started,'a core-tier upgrade would re-bill the cached transcript, so the wire stays identical');
 await grow.call({names:['subagent'],enable:true});grow.hooks.turn_end({toolResults:[]},grow.ctx);
 assert.ok(grow.active().includes('subagent'),'an explicit request still widens the wire');
 // complex start, then warm: a mechanical follow-up must not shrink it
 const keep=make();
 keep.hooks.before_agent_start({prompt:'Refactor the authentication module across the repository.'}, keep.ctx);
 keep.events['adaptive-pipeline-selection']({sessionManager:keep.ctx.sessionManager,tier:'complex',names:[],beforeStart:true});
 keep.hooks.turn_end({toolResults:[]},keep.ctx);
 const wide=[...keep.active()].sort();
 assert.ok(wide.includes('subagent'));
 warm(keep);keep.hooks.turn_end({toolResults:[]},keep.ctx);
 keep.events['adaptive-pipeline-selection']({sessionManager:keep.ctx.sessionManager,tier:'direct',names:[],beforeStart:true});
 keep.hooks.turn_end({toolResults:[]},keep.ctx);
 assert.deepEqual([...keep.active()].sort(),wide,'dropping schemas never helps the model and re-bills the transcript');
 // the same flips on a cold cache keep their original, proportionate behavior
 const cold=make();
 cold.hooks.before_agent_start({prompt:'Refactor the authentication module across the repository.'}, cold.ctx);
 cold.events['adaptive-pipeline-selection']({sessionManager:cold.ctx.sessionManager,tier:'complex',names:[],beforeStart:true});
 cold.hooks.turn_end({toolResults:[]},cold.ctx);
 cold.events['adaptive-pipeline-selection']({sessionManager:cold.ctx.sessionManager,tier:'direct',names:[],beforeStart:true});
 cold.hooks.turn_end({toolResults:[]},cold.ctx);
 assert.ok(!cold.active().includes('subagent'),'a cold or tiny prefix still simplifies');
 for(const name of DIRECT_CORE_TOOLS)assert.ok(cold.active().includes(name),name);
});

test('clearly-UI work gets its visual tools on the first wire, other work does not', () => {
 const tools = ['render_see','ui_explore','visual_review','image_understand','browser_session','creative_direct'];
 const wire = text => {
  const f = fixture(tools.filter(name => name !== 'browser_session').map(name => ({name,description:name,parameters:{type:'object'}})));
  f.hooks.input({source:'interactive',text,requestId:'ui'}, f.ctx);
  f.hooks.before_agent_start({prompt:text}, f.ctx);
  return f.active();
 };
 for (const text of ['add a dark mode toggle to the web app', 'Polish the dashboard']) for (const name of tools) assert.ok(wire(text).includes(name), `${text}: ${name}`);
 for (const text of ['fix the memory leak in the server', 'how do I polish the dashboard?']) for (const name of tools) assert.ok(!wire(text).includes(name), `${text}: ${name}`);
});

test('inferred schemas kept during a warm stretch are still released once the cache is cold', async () => {
 const {CORE_TOOLS}=await import(pathToFileURL(path.join(agent,'extensions/lib/tool-discovery.ts')));
 const model={provider:'deepseek',id:'deepseek-flash',cost:{input:0.3,output:1.2,cacheRead:0.006,cacheWrite:0}};
 const f=fixture([...CORE_TOOLS,'image_generate','image_understand'].map(name=>typeof name==='string'?{name,description:name,parameters:{type:'object'}}:name));
 f.ctx.model=model;
 const stamp=(age)=>({type:'message',message:{role:'assistant',timestamp:Date.now()-age,usage:{input:2000,cacheRead:120000,cacheWrite:0}}});
 f.hooks.input({source:'interactive',text:'Generate an image of a red kite for the landing page',requestId:'a'}, f.ctx);
 f.hooks.before_agent_start({prompt:'Generate an image of a red kite for the landing page'}, f.ctx);
 assert.ok(f.active().includes('image_generate'),'the intent bundle staged the studio tool on the first task');
 f.entries.push(stamp(2000));
 f.hooks.input({source:'interactive',text:'Correct teh to the in README.md. One-line typo.',requestId:'b'}, f.ctx);
 f.hooks.before_agent_start({prompt:'Correct teh to the in README.md. One-line typo.'}, f.ctx);
 assert.ok(f.active().includes('image_generate'),'warm: dropping the schema would re-bill the transcript');
 f.entries.length=0;f.entries.push(stamp(3*3600_000));
 f.hooks.input({source:'interactive',text:'Fix the typo in CONTRIBUTING.md. One-line typo.',requestId:'c'}, f.ctx);
 f.hooks.before_agent_start({prompt:'Fix the typo in CONTRIBUTING.md. One-line typo.'}, f.ctx);
 assert.ok(!f.active().includes('image_generate'),'cold again: the inferred schema is released as before');
});

test('a prompt sent while the agent is busy is rejected by the host and must not move the wire', async () => {
 const {CORE_TOOLS}=await import(pathToFileURL(path.join(agent,'extensions/lib/tool-discovery.ts')));
 const f=fixture([...CORE_TOOLS].map(name=>({name,description:name,parameters:{type:'object'}})));
 f.ctx.isIdle=()=>false;
 f.hooks.input({source:'interactive',text:'Correct teh to the in README.md. One-line typo.',requestId:'busy'}, f.ctx);
 assert.ok(f.active().includes('subagent'),'nothing was staged for a rejected prompt');
 f.ctx.isIdle=()=>true;
 f.hooks.input({source:'interactive',text:'Correct teh to the in README.md. One-line typo.',requestId:'idle'}, f.ctx);
 assert.ok(!f.active().includes('subagent'),'an idle prompt is staged at input');
});

test('the wire is staged when the prompt is accepted, so the host snapshots the final head before extensions rewrite it', async () => {
 const {CORE_TOOLS}=await import(pathToFileURL(path.join(agent,'extensions/lib/tool-discovery.ts')));
 const f=fixture([...CORE_TOOLS].map(name=>({name,description:name,parameters:{type:'object'}})));
 assert.ok(f.active().includes('subagent'),'a fresh session starts with the whole core wire');
 f.hooks.input({source:'interactive',text:'Correct teh to the in README.md. One-line typo.',requestId:'r1'}, f.ctx);
 assert.ok(!f.active().includes('subagent'),'staged at input: the host snapshots the prompt after this, before any before_agent_start handler can pin it');
 const staged=[...f.active()].sort();
 f.hooks.before_agent_start({prompt:'Correct teh to the in README.md. One-line typo.'}, f.ctx);
 assert.deepEqual([...f.active()].sort(),staged,'the hook finds the prompt already staged and changes nothing');
 // a queued steer belongs to the running turn and must not move the wire
 f.hooks.input({source:'interactive',text:'Also refactor the whole authentication module and use subagent',requestId:'r2',streamingBehavior:'steer'}, f.ctx);
 assert.deepEqual([...f.active()].sort(),staged,'a steer does not restage the head');
});

test('named core tools and adaptive opt-out retain caller intent', () => {
 const f=fixture();
 f.hooks.before_agent_start({prompt:'Use session_self to inspect this session.'}, f.ctx);
 assert.ok(f.active().includes('session_self'));
 f.events['adaptive-pipeline-selection']({sessionManager:f.ctx.sessionManager,tier:'direct',names:[],beforeStart:true});
 assert.ok(f.active().includes('session_self'),'following native adaptive event retains explicit named intent');
 f.hooks.input({source:'interactive',text:'Correct a typo',requestId:'next'});
 f.hooks.before_agent_start({prompt:'Correct a typo'},f.ctx);
 assert.ok(!f.active().includes('session_self'),'new accepted input retires prior named-only selection');
 const prior=process.env.PI_ADAPTIVE_EXECUTION;process.env.PI_ADAPTIVE_EXECUTION='off';
 try{const g=fixture();g.hooks.before_agent_start({prompt:'One-line typo'},g.ctx);assert.ok(g.active().includes('subagent'));}
 finally{if(prior===undefined)delete process.env.PI_ADAPTIVE_EXECUTION;else process.env.PI_ADAPTIVE_EXECUTION=prior;}
});

test('exact specialized tool requests stage without a skill route and exclude examples, paths and negation', async () => {
 const {requestedToolNames}=await import(pathToFileURL(path.join(agent,'extensions/lib/tool-discovery.ts')));
 const names=['image_crop','http_request','browser_session'];
 assert.deepEqual(requestedToolNames('Use image_crop to inspect the reference.',names),['image_crop']);
 assert.deepEqual(requestedToolNames('Use image_crop.',names),['image_crop'],'sentence punctuation is not part of a tool name');
 assert.deepEqual(requestedToolNames('```\nNo tools.\n```\nUse image_crop.',names),['image_crop'],'example exclusions do not override the task');
 for(const prompt of ['Do not use image_crop.','Explain how to use image_crop.','> Use image_crop','```\nUse image_crop\n```','Read src/image_crop.ts','Use image_crop_backup','No tools. Use image_crop.'])
  assert.deepEqual(requestedToolNames(prompt,names),[],prompt);
 assert.deepEqual(requestedToolNames('Use http_request without browser_session, then inspect the result.',names),['http_request']);
 assert.deepEqual(requestedToolNames('Do not use browser_session, but use http_request.',names),['http_request']);
 const f=fixture([{name:'image_crop',description:'Crop a reference image',parameters:{type:'object'}}]);
 f.hooks.before_agent_start({prompt:'Use image_crop to inspect the reference. No skills.'},f.ctx);
 assert.ok(f.active().includes('image_crop'));
 assert.equal(f.executed(),0,'staging does not perform the tool action');
 const g=fixture([{name:'image_crop',description:'Crop a reference image'}]);
 g.api.setActiveTools(['read','tool_search']);
 g.hooks.before_agent_start({prompt:'Use image_crop.'},g.ctx);
 assert.deepEqual(g.active(),['read','tool_search'],'a named request cannot expand a host ceiling');
});

test('tool detail explains inputs, actions and staged status without execution or unbounded schemas', async () => {
 const f=fixture([{name:'structured_probe',description:'Inspect bounded records. '+ 'x'.repeat(2000),parameters:{type:'object',required:['action','path'],properties:{
  action:{anyOf:[{type:'string',const:'inspect'},{type:'string',const:'query'}]},
  path:{type:'string',description:'Workspace file to inspect'},
  limit:{type:'integer'}, ...Object.fromEntries(Array.from({length:20},(_,i)=>['option_'+i,{type:'object',properties:{nested:{description:'secret nested detail'}}}]))
 }},promptGuidelines:['Retain the result evidence.']}]);
 const before=f.active().slice();
 const preview=await f.call({names:['structured_probe'],enable:false,detail:true});
 const tool=preview.details.tools[0];
 assert.equal(tool.active,false);assert.equal(tool.staged,false);assert.equal(tool.description.length,800);
 assert.deepEqual(tool.inputs[0],{name:'action',required:true,type:'string',choices:['inspect','query']});
 assert.equal(tool.inputs[1].required,true);assert.equal(tool.inputs[2].required,false);
 assert.equal(tool.inputs.length,12);assert.equal(tool.moreInputs,11);
 assert.doesNotMatch(JSON.stringify(tool),/secret nested detail/);
 assert.deepEqual(f.active(),before);assert.equal(f.executed(),0);
 const activation=await f.call({names:['structured_probe']});
 assert.equal(activation.details.tools[0].active,false);assert.equal(activation.details.tools[0].staged,true);
 f.hooks.turn_end();
 const live=await f.call({names:['structured_probe'],enable:false,detail:true});
 assert.equal(live.details.tools[0].active,true);assert.equal(live.details.tools[0].staged,false);
 assert.equal(f.executed(),0);
});

test('a tool the request leaves out is neither staged nor reported as available', async () => {
 const f=fixture(['ui_recipe','image_generate'].map(name=>({name,description:name.replaceAll('_',' '),parameters:{type:'object'}})));
 f.events['adaptive-pipeline-selection']({sessionManager:f.ctx.sessionManager,scope:'task',task:'Build a scroll interface. No image generation.',tier:'complex',names:['ui_recipe'],beforeStart:true});
 const answer=await f.call({names:['image_generate','ui_recipe']});
 const [left,kept]=['image_generate','ui_recipe'].map(name=>answer.details.tools.find(tool=>tool.name===name));
 assert.equal(left.active,false);assert.equal(left.staged,false);
 assert.match(left.unavailable,/leave this tool out/);
 assert.equal(kept.unavailable,undefined,'a tool the request allows carries no refusal');
 f.hooks.turn_end();
 assert.ok(!f.active().includes('image_generate'),'the next request does not offer what the answer called unavailable');
});

test('a tool the host did not take is reported from the host\'s own active set, not as staged', async () => {
 const f=fixture(['takes_hold','host_refuses'].map(name=>({name,description:name.replaceAll('_',' '),parameters:{type:'object'}})),{drop:['host_refuses']});
 const asked=await f.call({names:['takes_hold','host_refuses']});
 assert.deepEqual(asked.details.tools.map(tool=>[tool.name,tool.active,tool.staged]),[['takes_hold',false,true],['host_refuses',false,true]],'both wait for the next turn');
 f.hooks.turn_end();
 assert.ok(f.active().includes('takes_hold'));assert.ok(!f.active().includes('host_refuses'));
 const [taken]=(await f.call({names:['takes_hold'],enable:false})).details.tools;
 assert.deepEqual([taken.active,taken.staged,taken.unavailable],[true,false,undefined]);
 for(const enable of [false,true]){
  const refusal=await f.call({names:['takes_hold','host_refuses'],enable});
  assert.equal(refusal.isError,true,'what the host holds is the answer: the refused tool is not reported as staged or active');
  assert.deepEqual(refusal.details.names,['host_refuses']);
  assert.match(refusal.details.unavailable.host_refuses,/host did not take this tool/);
 }
 assert.ok(!f.active().includes('host_refuses'),'asking again does not put back what the host refused');
});

test('restored authored routing survives the first synthetic continuation and yields to new user work', async () => {
 const f=fixture(['ui_recipe','image_generate','video_project'].map(name=>({name,description:name.replaceAll('_',' '),parameters:{type:'object'}})));
 f.events['adaptive-pipeline-selection']({sessionManager:f.ctx.sessionManager,scope:'task',task:'Build a scroll interface. No image generation.',tier:'complex',names:['ui_recipe'],beforeStart:true});
 f.hooks.before_agent_start({prompt:'Generate a video clip and image'},f.ctx);
 assert.ok(f.active().includes('ui_recipe'));
 assert.ok(!f.active().includes('video_project'));assert.ok(!f.active().includes('image_generate'));
 f.hooks.input({source:'rpc',text:'Create a video with generated images.',requestId:'new-human-task'});
 f.hooks.before_agent_start({prompt:'Create a video with generated images.'},f.ctx);
 assert.ok(f.active().includes('video_project'));assert.ok(f.active().includes('image_generate'));
 assert.equal(f.executed(),0,'schema staging never executes a restored or newly selected tool');
});

test("a control looked for on a live page surfaces browser_session, a page source file does not", async () => {
  const { intentBundleTools } = await import(pathToFileURL(path.resolve("agent/extensions/lib/tool-discovery.ts")).href);
  for (const prompt of [
    "find the checkout button on the page and tell me if it is disabled",
    "where is the login link on this site?",
    "locate the search field within the website",
  ]) assert.ok(intentBundleTools(prompt).includes("browser_session"), prompt);
  for (const prompt of [
    "find the submit button in the page component and rename its handler",
    "look for the menu element in the page template",
    "find the tab in the page file that renders settings",
    "find every link to the docs in the repository",
  ]) assert.ok(!intentBundleTools(prompt).includes("browser_session"), prompt);
});

test('plain-language browser and desktop actions stage the right tool without activating on exclusions', async () => {
 const { intentBundleTools } = await import('../agent/extensions/lib/tool-discovery.ts');
 for (const [task,name] of [['Use my signed-in Chrome tab','chrome'],['Open the browser and test the form','browser_session'],['Use computer use to click the button','computer_use']])
   assert.ok(intentBundleTools(task).includes(name),task);
 for (const task of ['Do not use Chrome to log in','Review the browser extension source code','Explain how computer use works'])
   assert.ok(!intentBundleTools(task).some(name=>['chrome','browser_session','computer_use'].includes(name)),task);
});

test('document requests keep Yunpowers on the first turn within the host tool list', () => {
 const text = 'technical document layout typography print report exchange log palette';
 for (const enabled of [true, false]) {
  const f = fixture([{name:'yunpowers',description:'Search guides',parameters:{type:'object'}}]);
  if (!enabled) f.api.setActiveTools(['read','tool_search']);
  f.hooks.input({source:'interactive',text,requestId:'document'}, f.ctx);
  f.hooks.before_agent_start({prompt:text}, f.ctx);
  assert.equal(f.active().includes('yunpowers'), enabled);
 }
});
