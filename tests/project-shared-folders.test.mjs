import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveProjectChain } from "../agent/extensions/lib/project-identity.ts";

test("a Desktop project id does not make every folder below it one project", (t) => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "shared-folders-"));
  const previous = process.env.HOME;
  process.env.HOME = path.join(scratch, "home");
  t.after(() => { process.env.HOME = previous; fs.rmSync(scratch, { recursive: true, force: true }); });
  const desktop = path.join(process.env.HOME, "Desktop"), film = path.join(desktop, "videos", "film");
  fs.mkdirSync(film, { recursive: true });
  fs.writeFileSync(path.join(desktop, ".pi-project-id"), "prj_0123456789ab\n");
  const env = { PI_CODING_AGENT_DIR: path.join(scratch, "agent") };
  assert.equal(resolveProjectChain(desktop, {}, env)[0].identity.id, "prj_0123456789ab");
  assert.ok(resolveProjectChain(film, {}, env).every((link) => link.identity.id !== "prj_0123456789ab"));
});
