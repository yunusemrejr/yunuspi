import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { venvPython } from "../agent/extensions/lib/film.ts";

test("local Python tools find their venv on Windows and elsewhere", async () => {
  assert.equal(venvPython("v", "win32"), path.join("v", "Scripts", "python.exe"));
  assert.equal(venvPython("v", "linux"), path.join("v", "bin", "python"));
  for (const file of ["video-listen.ts", "video-studio.ts"]) {
    const url = new URL(`../agent/extensions/lib/${file}`, import.meta.url);
    assert.doesNotMatch(fs.readFileSync(url, "utf8"), /"venv", "bin", "python"/, file);
    await import(url);
  }
});
