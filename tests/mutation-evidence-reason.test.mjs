import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { snapshotTrackedMutations } from "../agent/extensions/pi-subagents/src/runs/shared/mutation-evidence.ts";

test("a folder that is not a repository records a short reason, not git's help text", t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-no-repo-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const snapshot = snapshotTrackedMutations(cwd);
  assert.ok(snapshot.unavailable);
  assert.ok(snapshot.unavailable.length <= 300, `${snapshot.unavailable.length} characters`);
});
