import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { selfMutationDenial } from "../../../../lib/self-mutation-guard.ts";
import { managedRepositoryIdentity, runManagedGit } from "./git-command.ts";
import { isCompletedParallelHandoffChildStatus, readParallelHandoffManifest, recordParallelHandoffIntegration } from "./parallel-handoff.ts";
import { formatWorktreePath } from "./worktree-overlaps.ts";

function checked(cwd: string, args: string[]): string {
	const result = runManagedGit(cwd, args);
	if (result.status !== 0) throw new Error(result.stderr.trim() || `git ${args[0]} failed`);
	return result.stdout;
}

type ApplyFailure = { kind: "collides"; reason: string } | { kind: "failed"; message: string };

// git apply lines that mean "the patch does not fit this tree"; each captures the patched path.
const COLLISION_ERRORS = [
	/^error: patch failed: (.+):\d+$/,
	/^error: (.+): (?:patch does not apply|already exists.*|does not exist.*|No such file or directory|does not match.*|wrong type.*)$/,
	/^error: binary patch (?:does not apply to|to) '(.+?)'(?: creates incorrect result.*)?$/,
];

/** A non-zero git apply is a collision only when every error line is one; a corrupt patch or an I/O error is a failure. */
function classifyApplyFailure(stderr: string): ApplyFailure {
	const lines = stderr.trim().split(/\r?\n/).filter(Boolean);
	const errors = lines.filter(line => /^(?:error|fatal): /.test(line));
	const files = new Set<string>();
	let collides = errors.length > 0;
	for (const line of errors) {
		const file = COLLISION_ERRORS.map(pattern => pattern.exec(line)?.[1]).find(Boolean);
		if (file) files.add(file); else collides = false;
	}
	if (collides) return { kind: "collides", reason: [...files].slice(0, 8).map(formatWorktreePath).join(", ") };
	return { kind: "failed", message: formatWorktreePath((errors[0] ?? lines[0] ?? "git apply failed").slice(0, 200)) };
}

function patchPaths(cwd: string, patch: string): string[] {
	const fields = checked(cwd, ["apply", "--numstat", "-z", "--", patch]).split("\0");
	const files: string[] = [];
	for (let i = 0; i < fields.length - 1; i++) {
		const file = /^[-\d]+\t[-\d]+\t([\s\S]*)$/.exec(fields[i]!)?.[1];
		if (file === undefined) throw new Error("Unexpected git apply --numstat output.");
		if (file) files.push(file);
		else files.push(fields[++i]!, fields[++i]!);
	}
	return files;
}

function untracked(cwd: string, files: string[]): string[] {
	if (!files.length) return [];
	// Include ignored paths too, but only inspect paths named by the patch.
	return checked(cwd, ["ls-files", "--others", "-z", "--", ...files.map(file => `:(top,literal)${file}`)]).split("\0").filter(Boolean);
}

function shellPath(file: string): string {
	return "'" + file.replaceAll("'", "'\"'\"'") + "'";
}

function realPath(candidate: unknown): string | undefined {
	if (typeof candidate !== "string" || !path.isAbsolute(candidate)) return undefined;
	try { return fs.realpathSync(candidate); } catch { return undefined; }
}

function pathInside(root: string, candidate: string): boolean {
	const relative = path.relative(root, candidate);
	return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

/** The handoff manifest sits in the artifact directory (background) or in its handoffs/ subdirectory (foreground); patches live below that. */
function patchArtifactRoot(handoffPath: string): string {
	const manifestDir = fs.realpathSync(path.dirname(handoffPath));
	return path.basename(manifestDir) === "handoffs" ? path.dirname(manifestDir) : manifestDir;
}

/** Stricter than the manifest schema check: a manifest is data, so every path it names is verified before git reads it. */
function assertHandoffTrusted(handoffPath: string, repo: { workTree: string; commonDir: string }, groups: Iterable<{ repoRoot: unknown; commonDir?: unknown }>, patches: readonly unknown[]): void {
	const manifest = fs.lstatSync(handoffPath);
	if (manifest.isSymbolicLink() || !manifest.isFile()) throw new Error(`Parallel handoff manifest is not a regular file: ${handoffPath}`);
	for (const group of groups) {
		const root = realPath(group.repoRoot);
		if (root !== repo.workTree) throw new Error(`Worktree handoff does not belong to this checkout: it records repository ${String(group.repoRoot)}, this checkout is ${repo.workTree}.`);
		if (group.commonDir !== undefined && realPath(group.commonDir) !== repo.commonDir) throw new Error(`Worktree handoff does not belong to this checkout: it records git directory ${String(group.commonDir)}, this checkout uses ${repo.commonDir}.`);
	}
	const artifacts = patchArtifactRoot(handoffPath);
	for (const patch of patches) {
		const resolved = realPath(patch);
		if (resolved !== undefined && !pathInside(artifacts, resolved)) throw new Error(`Worktree handoff patch path is outside its artifact directory ${artifacts}: ${String(patch)}`);
	}
}

/** Removes the scratch checkout and its registration; returns a note only when the registration could not be cleared. */
function removeScratchWorktree(repoRoot: string, scratch: string, target: string): string | undefined {
	const names = new Set([target]);
	const real = realPath(scratch);
	if (real) names.add(path.join(real, path.basename(target)));
	runManagedGit(repoRoot, ["worktree", "remove", "--force", target]);
	fs.rmSync(scratch, { recursive: true, force: true });
	runManagedGit(repoRoot, ["worktree", "prune"]);
	const listed = runManagedGit(repoRoot, ["worktree", "list", "--porcelain"]);
	if (listed.status !== 0) return `Could not verify that the scratch worktree ${target} was unregistered: ${listed.stderr.trim().split(/\r?\n/)[0] || "git worktree list failed"}`;
	const stillRegistered = listed.stdout.split(/\r?\n/).some(line => line.startsWith("worktree ") && names.has(line.slice("worktree ".length)));
	return stillRegistered ? `Scratch worktree ${target} is still registered in ${repoRoot}; run 'git worktree prune' there.` : undefined;
}

export function integrateWorktreeHandoff(input: { cwd: string; handoffPath: string; mode: "check" | "apply"; children?: readonly number[] }): string {
	const manifest = readParallelHandoffManifest(input.handoffPath);
	if (!manifest) throw new Error(`Parallel handoff manifest not found: ${input.handoffPath}`);
	const repo = managedRepositoryIdentity(input.cwd);
	const children = manifest.groups.flatMap(group => group.children.map(child => ({ group, child })))
		.sort((a, b) => a.child.index - b.child.index);
	const requested = input.children === undefined ? undefined : new Set(input.children);
	if (requested && [...requested].some(number => !Number.isSafeInteger(number) || !children.some(({ child }) => child.index + 1 === number))) {
		throw new Error("worktree.integrate children must be existing 1-based task numbers from the handoff.");
	}
	const selected = children.filter(({ child }) => !requested || requested.has(child.index + 1));
	const groups = selected.length ? new Set(selected.map(({ group }) => group)) : manifest.groups;
	assertHandoffTrusted(input.handoffPath, repo, groups, selected.filter(({ child }) => !child.patch.error).map(({ child }) => child.patch.path));
	const warnings: string[] = [];
	const head = checked(repo.workTree, ["rev-parse", "HEAD"]).trim();
	for (const group of groups) {
		if (typeof group.baseCommit !== "string" || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(group.baseCommit)) throw new Error("Invalid base commit in worktree handoff.");
		const ancestry = runManagedGit(repo.workTree, ["merge-base", "--is-ancestor", group.baseCommit, head]);
		if (ancestry.status === 1) warnings.push(`Pinned base ${group.baseCommit} is not an ancestor of HEAD; trying the patches anyway.`);
		else if (ancestry.status !== 0) warnings.push(`Could not verify whether pinned base ${group.baseCommit} is an ancestor of HEAD; trying the patches anyway.`);
	}

	const applying = input.mode === "apply";
	if (applying && checked(repo.workTree, ["status", "--porcelain=v1", "--untracked-files=no", "--ignore-submodules=none"]).length) {
		throw new Error("Worktree integration requires a clean tracked checkout. Preserve existing changes; use an isolated clean checkout or prepare only task-owned changes, without bulk-stashing or committing peer work.");
	}
	const lines = [...new Set(warnings)];
	const applied: number[] = [];
	const added = new Set<string>();
	const scratch = applying ? undefined : fs.mkdtempSync(path.join(os.tmpdir(), "pi-worktree-integrate-"));
	const target = scratch ? path.join(scratch, "checkout") : repo.workTree;
	let scratchNote: string | undefined;
	let stoppedAt: number | undefined;
	try {
		if (scratch) checked(repo.workTree, ["worktree", "add", "--detach", "--quiet", target, head]);
		for (const [position, { child }] of selected.entries()) {
			const label = `Task ${child.index + 1}: `;
			const patch = child.patch.path;
			const skipped = "skipped: ";
			if (!isCompletedParallelHandoffChildStatus(child.status)) { lines.push(label + skipped + child.status); continue; }
			if (child.patch.error) { lines.push(label + skipped + formatWorktreePath(String(child.patch.error))); continue; }
			if (typeof patch !== "string" || !path.isAbsolute(patch)) { lines.push(label + skipped + "invalid patch path"); continue; }
			let stat;
			try { stat = fs.lstatSync(patch); } catch { lines.push(label + skipped + "patch file unavailable"); continue; }
			if (!stat.isFile()) { lines.push(label + skipped + "patch is not a regular file"); continue; }
			if (!stat.size) { lines.push(label + skipped + "empty patch"); continue; }
			let files: string[] = [];
			let failure: ApplyFailure | undefined;
			try { if (applying) files = patchPaths(target, patch); }
			catch (error) { failure = classifyApplyFailure(String(error instanceof Error ? error.message : error)); }
			const before = new Set(failure ? [] : untracked(target, files));
			if (!failure) {
				const result = runManagedGit(target, ["apply", "--", patch]);
				if (result.status !== 0) failure = classifyApplyFailure(result.stderr);
			}
			if (failure?.kind === "collides") { lines.push(label + (applying ? skipped : "") + "collides: " + failure.reason); continue; }
			if (failure) {
				lines.push(label + "failed: " + failure.message);
				if (!applying) continue;
				stoppedAt = child.index;
				const notAttempted = selected.slice(position + 1).map(({ child: later }) => `Task ${later.index + 1}`);
				lines.push(`Stopped at Task ${child.index + 1}; applied before it: ${applied.map(index => `Task ${index + 1}`).join(", ") || "none"}.${notAttempted.length ? ` Not attempted: ${notAttempted.join(", ")}.` : ""} Inspect the working tree (git status, git diff) before going on.`);
				break;
			}
			lines.push(label + (applying ? "applied" : "applies"));
			applied.push(child.index);
			for (const file of untracked(target, files)) if (!before.has(file)) added.add(file);
		}
	} finally {
		if (scratch) scratchNote = removeScratchWorktree(repo.workTree, scratch, target);
	}
	if (scratchNote) lines.push(scratchNote);
	if (selected.length === 0) lines.push("No child patches selected.");
	if (applying) {
		const modified = checked(repo.workTree, ["diff", "--name-only", "-z", "HEAD", "--"]).split("\0").filter(Boolean);
		const newFiles = untracked(repo.workTree, [...added]).filter(file => added.has(file)).sort();
		lines.push(`Modified files: ${modified.map(formatWorktreePath).join(", ") || "none"}`, `New files: ${newFiles.map(formatWorktreePath).join(", ") || "none"}`);
		if (modified.length) lines.push(`To undo this apply's edits to tracked files, from the repository root: git --literal-pathspecs checkout -- ${modified.map(shellPath).join(" ")}`);
		if (newFiles.length) lines.push(`New files to delete by hand: ${newFiles.map(formatWorktreePath).join(", ")}`);
		if (applied.length) {
			try {
				const denied = selfMutationDenial(input.handoffPath, repo.workTree, false);
				if (denied) throw new Error(denied);
				recordParallelHandoffIntegration(input.handoffPath, manifest, applied);
			}
			catch (error) { lines.push(`Applied patches, but could not record integration: ${error instanceof Error ? error.message : String(error)}`); }
		}
		if (stoppedAt === undefined) lines.push("Run the project's checks, commit, then worktree.discard to remove the children's worktrees.");
	} else {
		lines.push("Use worktree.integrate with mode='apply' to bring applicable patches into the parent checkout.");
	}
	return lines.join("\n");
}
