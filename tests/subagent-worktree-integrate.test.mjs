import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createWorktrees, diffWorktrees, formatWorktreeDiffSummary } from "../agent/extensions/pi-subagents/src/runs/shared/worktree.ts";
import { integratedHandoffChildren, readParallelHandoffManifest, writeParallelHandoffGroup } from "../agent/extensions/pi-subagents/src/runs/shared/parallel-handoff.ts";
import { integrateWorktreeHandoff } from "../agent/extensions/pi-subagents/src/runs/shared/worktree-integrate.ts";
import { findWorktreeOverlaps, formatWorktreeOverlaps } from "../agent/extensions/pi-subagents/src/runs/shared/worktree-overlaps.ts";
import { DEFAULT_SUBAGENT_TOOL_DESCRIPTION } from "../agent/extensions/pi-subagents/src/extension/tool-description.ts";

const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "core.hooksPath=/dev/null", "-C", cwd, ...args], {
	encoding: "utf8", env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))),
}).trim();
const write = (dir, file, data) => fs.writeFileSync(path.join(dir, file), data);
const read = (dir, file) => fs.readFileSync(path.join(dir, file), "utf8");

function fixture(t, changes, statuses = []) {
	const temp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-integrate-test-"));
	t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
	const cwd = path.join(temp, "parent");
	fs.mkdirSync(cwd);
	git(cwd, "init", "-q");
	write(cwd, "a.txt", "base\n");
	write(cwd, "b.txt", "base\n");
	write(cwd, "image.bin", Buffer.from([0, 1, 2]));
	git(cwd, "add", ".");
	git(cwd, "commit", "-qm", "base");
	const setup = createWorktrees(cwd, "worktree-fixture", changes.length, { baseDir: temp });
	changes.forEach((change, index) => change(setup.worktrees[index].path));
	const agents = changes.map((_, i) => `worker-${i + 1}`);
	const diffs = diffWorktrees(setup, agents, path.join(temp, "patches with spaces"));
	assert.deepEqual(diffs.map(diff => diff.error), agents.map(() => undefined));
	const handoffPath = path.join(temp, "handoff.json");
	writeParallelHandoffGroup({ manifestPath: handoffPath, runId: "worktree-fixture", mode: "parallel", source: "foreground", cwd, stepIndex: 0, flatStartIndex: 0, setup, diffs, results: agents.map((agent, index) => ({ agent, status: statuses[index] ?? "completed", summary: "done" })) });
	return { cwd, handoffPath, diffs, integrate: (mode, children) => integrateWorktreeHandoff({ cwd, handoffPath, mode, children }) };
}

test("worktree overlap detection deduplicates tasks and sorts paths and tasks", () => {
	const child = (index, ...changedFiles) => ({ index, changedFiles });
	assert.deepEqual(findWorktreeOverlaps([child(0, "a", "a"), child(1, "b")]), []);
	assert.deepEqual(findWorktreeOverlaps([child(2, "z", "a"), child(0, "z", "a"), child(1, "z")]), [
		{ path: "a", tasks: [1, 3] }, { path: "z", tasks: [1, 2, 3] },
	]);
	const many = Array.from({ length: 15 }, (_, i) => `path-${String(i).padStart(2, "0")}`);
	const overlaps = findWorktreeOverlaps([child(0, ...many), child(1, ...many)]);
	assert.equal(overlaps.length, 15);
	const line = formatWorktreeOverlaps(overlaps);
	assert.match(line, /path-11 \(Task 1, Task 2\); and 3 more$/);
	assert.doesNotMatch(line, /path-12/);
});

test("capture includes both rename paths in the summary and manifest", t => {
	const { diffs, handoffPath } = fixture(t, [
		dir => fs.renameSync(path.join(dir, "a.txt"), path.join(dir, "renamed.txt")),
		dir => { write(dir, "a.txt", "edited\n"); write(dir, "renamed.txt", "added\n"); },
	]);
	assert.deepEqual(diffs[0].changedFiles, ["a.txt", "renamed.txt"]);
	assert.match(formatWorktreeDiffSummary(diffs), /Changed by more than one child \(integrate these by hand or in order\): a.txt \(Task 1, Task 2\); renamed.txt \(Task 1, Task 2\)\n\nFull patches:/);
	assert.deepEqual(readParallelHandoffManifest(handoffPath).overlaps, [{ stepIndex: 0, paths: [
		{ path: "a.txt", tasks: [1, 2] }, { path: "renamed.txt", tasks: [1, 2] },
	] }]);
});

test("check leaves the parent and worktree registrations unchanged; apply leaves text and binary changes unstaged", t => {
	const { cwd, integrate, handoffPath } = fixture(t, [
		dir => write(dir, "a.txt", "first\n"),
		dir => { write(dir, "b.txt", "second\n"); write(dir, "image.bin", Buffer.from([0, 3, 4])); write(dir, "new file.txt", "new\n"); },
		() => {},
	]);
	const before = git(cwd, "worktree", "list", "--porcelain");
	assert.match(integrate("check"), /Task 1: applies\nTask 2: applies\nTask 3: skipped: empty patch/);
	assert.equal(git(cwd, "status", "--porcelain"), "");
	assert.equal(git(cwd, "worktree", "list", "--porcelain"), before);
	assert.equal(readParallelHandoffManifest(handoffPath).integration, undefined);
	write(cwd, "unrelated.txt", "keep\n");
	const report = integrate("apply");
	assert.match(report, /Task 1: applied\nTask 2: applied\nTask 3: skipped: empty patch/);
	assert.match(report, /Modified files: a.txt, b.txt, image.bin\nNew files: new file.txt/);
	assert.match(report, /git --literal-pathspecs checkout -- 'a\.txt' 'b\.txt' 'image\.bin'\nNew files to delete by hand: new file\.txt\n/);
	assert.doesNotMatch(report, /checkout -- \.(?:\s|$)/);
	assert.doesNotMatch(report, /git\b[^\n]*\bclean\b/);
	assert.doesNotMatch(report, /unrelated.txt/);
	assert.match(report, /Run the project's checks, commit, then worktree.discard to remove the children's worktrees\.$/);
	assert.equal(read(cwd, "a.txt"), "first\n");
	assert.equal(read(cwd, "b.txt"), "second\n");
	assert.deepEqual(fs.readFileSync(path.join(cwd, "image.bin")), Buffer.from([0, 3, 4]));
	assert.equal(git(cwd, "diff", "--cached", "--name-only"), "");
	assert.deepEqual([...integratedHandoffChildren(readParallelHandoffManifest(handoffPath))], [0, 1]);
});

test("colliding patches are skipped atomically and Task 1 remains applied", t => {
	const { cwd, integrate } = fixture(t, [
		dir => write(dir, "a.txt", "first\n"),
		dir => { write(dir, "a.txt", "second\n"); write(dir, "b.txt", "must not apply\n"); },
	]);
	const before = git(cwd, "worktree", "list", "--porcelain");
	assert.match(integrate("check", [2, 1]), /Task 1: applies\nTask 2: collides: a.txt/);
	assert.equal(git(cwd, "worktree", "list", "--porcelain"), before);
	assert.match(integrate("apply"), /Task 1: applied\nTask 2: skipped: collides: a.txt/);
	assert.equal(read(cwd, "a.txt"), "first\n");
	assert.equal(read(cwd, "b.txt"), "base\n");
});

test("a stopped worker cannot replace a corrected result or apply its other edits", t => {
	const { cwd, integrate, handoffPath } = fixture(t, [
		dir => { write(dir, "a.txt", "obsolete\n"); write(dir, "b.txt", "partial\n"); },
		dir => write(dir, "a.txt", "corrected\n"),
	], ["stopped", "completed"]);
	assert.match(integrate("check"), /Task 1: skipped: stopped\nTask 2: applies/);
	assert.match(integrate("apply", [1]), /Task 1: skipped: stopped/);
	assert.equal(read(cwd, "a.txt"), "base\n");
	assert.match(integrate("apply"), /Task 1: skipped: stopped\nTask 2: applied/);
	assert.equal(read(cwd, "a.txt"), "corrected\n");
	assert.equal(read(cwd, "b.txt"), "base\n");
	assert.deepEqual([...integratedHandoffChildren(readParallelHandoffManifest(handoffPath))], [1]);
});

test("apply refuses dirty tracked files and children selects only the requested task", t => {
	const { cwd, integrate } = fixture(t, [dir => write(dir, "a.txt", "first\n"), dir => write(dir, "b.txt", "second\n")]);
	write(cwd, "a.txt", "parent edit\n");
	assert.throws(() => integrate("apply", [2]), /requires a clean tracked checkout/);
	assert.equal(read(cwd, "a.txt"), "parent edit\n");
	assert.equal(read(cwd, "b.txt"), "base\n");
	git(cwd, "checkout", "--", "a.txt");
	assert.throws(() => integrate("apply", [3]), /existing 1-based task numbers/);
	const report = integrate("apply", [2]);
	assert.doesNotMatch(report, /Task 1/);
	assert.match(report, /Task 2: applied/);
	assert.equal(read(cwd, "a.txt"), "base\n");
	assert.equal(read(cwd, "b.txt"), "second\n");
});

test("the static subagent description explains worktree integration without growing", () => {
	assert.ok(DEFAULT_SUBAGENT_TOOL_DESCRIPTION.length <= 4059, String(DEFAULT_SUBAGENT_TOOL_DESCRIPTION.length));
	assert.match(DEFAULT_SUBAGENT_TOOL_DESCRIPTION, /worktree:true.*worktree.integrate \(check, then apply\)/);
});

const CORRUPT_PATCH = "diff --git a/b.txt b/b.txt\n--- a/b.txt\n+++ b/b.txt\n@@ -1 +1 @@\n-base\n";

test("a corrupt patch is a failure, not a collision: check continues, apply stops and names what was applied", t => {
	const { cwd, diffs, integrate, handoffPath } = fixture(t, [
		dir => write(dir, "a.txt", "first\n"),
		dir => write(dir, "b.txt", "second\n"),
		dir => write(dir, "image.bin", Buffer.from([0, 9, 9])),
	]);
	fs.writeFileSync(diffs[1].patchPath, CORRUPT_PATCH);
	assert.match(integrate("check"), /Task 1: applies\nTask 2: failed: error: corrupt patch at line \d+\nTask 3: applies/);
	const report = integrate("apply");
	assert.match(report, /Task 1: applied\nTask 2: failed: error: corrupt patch at line \d+\nStopped at Task 2; applied before it: Task 1\. Not attempted: Task 3\. Inspect the working tree/);
	assert.doesNotMatch(report, /Task 3: applied|collides|worktree\.discard/);
	assert.equal(read(cwd, "a.txt"), "first\n");
	assert.equal(read(cwd, "b.txt"), "base\n");
	assert.deepEqual(fs.readFileSync(path.join(cwd, "image.bin")), Buffer.from([0, 1, 2]));
	assert.deepEqual([...integratedHandoffChildren(readParallelHandoffManifest(handoffPath))], [0]);
});

test("a failure message is the first error line, at most 200 characters", t => {
	const { diffs, integrate } = fixture(t, [dir => write(dir, "a.txt", "first\n")]);
	fs.writeFileSync(diffs[0].patchPath, `diff --git a/${"x".repeat(400)} b/${"x".repeat(400)}\n--- a/${"x".repeat(400)}\n+++ b/${"x".repeat(400)}\n@@ -1 +1 @@\n-base\n`);
	const line = integrate("check").split("\n").find(entry => entry.startsWith("Task 1: failed: "));
	assert.ok(line, "expected a failed line");
	assert.ok(line.length <= "Task 1: failed: ".length + 200, String(line.length));
});

function failingGit(t, subcommands) {
	const bin = fs.mkdtempSync(path.join(os.tmpdir(), "pi-fake-git-"));
	const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
	fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh\nfor arg in "$@"; do case "$arg" in ${subcommands.join("|")}) echo "fatal: simulated $arg failure" >&2; exit 128;; esac; done\nexec '${real}' "$@"\n`, { mode: 0o755 });
	const original = process.env.PATH;
	process.env.PATH = `${bin}${path.delimiter}${original}`;
	t.after(() => { process.env.PATH = original; fs.rmSync(bin, { recursive: true, force: true }); });
}

test("a scratch worktree whose removal fails is pruned, leaving the parent's registrations unchanged", t => {
	const { cwd, integrate } = fixture(t, [dir => write(dir, "a.txt", "first\n")]);
	const before = git(cwd, "worktree", "list", "--porcelain");
	failingGit(t, ["remove"]);
	const report = integrate("check");
	assert.match(report, /Task 1: applies/);
	assert.doesNotMatch(report, /still registered/);
	assert.equal(git(cwd, "worktree", "list", "--porcelain"), before);
});

test("a scratch worktree that stays registered is reported", t => {
	const { cwd, integrate } = fixture(t, [dir => write(dir, "a.txt", "first\n")]);
	failingGit(t, ["remove", "prune"]);
	assert.match(integrate("check"), /Scratch worktree \S+ is still registered in \S+; run 'git worktree prune' there\./);
	assert.match(git(cwd, "worktree", "list", "--porcelain"), /pi-worktree-integrate-/);
});

test("a manifest patch path outside the artifact directory is refused, including through a symlinked directory", t => {
	const { cwd, diffs, handoffPath, integrate } = fixture(t, [dir => write(dir, "a.txt", "first\n")]);
	const outside = fs.mkdtempSync(path.join(os.tmpdir(), "pi-integrate-outside-"));
	t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
	const stolen = path.join(outside, "stolen.patch");
	fs.copyFileSync(diffs[0].patchPath, stolen);
	const point = patchPath => {
		const manifest = JSON.parse(fs.readFileSync(handoffPath, "utf8"));
		manifest.groups[0].children[0].patch.path = patchPath;
		fs.writeFileSync(handoffPath, JSON.stringify(manifest));
	};
	point(stolen);
	for (const mode of ["check", "apply"]) assert.throws(() => integrate(mode), error => error.message.includes("outside its artifact directory") && error.message.includes(stolen));
	const link = path.join(path.dirname(diffs[0].patchPath), "linked");
	fs.symlinkSync(outside, link);
	point(path.join(link, "stolen.patch"));
	assert.throws(() => integrate("apply"), /outside its artifact directory/);
	assert.equal(read(cwd, "a.txt"), "base\n");
});

test("a handoff recorded for another repository, or reached through a symlink, is refused", t => {
	const { handoffPath, cwd } = fixture(t, [dir => write(dir, "a.txt", "first\n")]);
	const other = fs.mkdtempSync(path.join(os.tmpdir(), "pi-integrate-other-"));
	t.after(() => fs.rmSync(other, { recursive: true, force: true }));
	git(other, "init", "-q");
	write(other, "a.txt", "base\n");
	git(other, "add", ".");
	git(other, "commit", "-qm", "base");
	assert.throws(() => integrateWorktreeHandoff({ cwd: other, handoffPath, mode: "check" }), error => error.message.includes("does not belong to this checkout") && error.message.includes(cwd) && error.message.includes(fs.realpathSync(other)));
	const link = path.join(path.dirname(handoffPath), "handoff-link.json");
	fs.symlinkSync(handoffPath, link);
	assert.throws(() => integrateWorktreeHandoff({ cwd, handoffPath: link, mode: "check" }), /not a regular file/);
});
