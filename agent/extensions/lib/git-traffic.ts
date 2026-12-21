/**
 * Cross-session git-index serialization & sibling uncommitted-work guard.
 *
 * 1. Scans all chained shell segments (tracking `cd` directory changes) to detect
 *    mutating git commands across `&&`, `||`, `;`, and newlines.
 * 2. Blocks `git restore`, `git checkout -- <path>`, `git clean`, and `git reset --hard`
 *    that would wipe uncommitted files owned by another live sibling session.
 * 3. Emits a once-per-cause pause when `git add -A` / `git add .` / `git add -u` would
 *    sweep uncommitted files owned by another live sibling into this session's staging area.
 * 4. Acquires a bounded cross-process async lock per repository root so concurrent
 *    sessions do not collide on `.git/index.lock`.
 */
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { agentDir, pathWithin, processIsAlive } from "./basics.ts";

const GIT_MUTATORS = new Set([
	"add", "am", "apply", "bisect", "checkout", "cherry-pick", "clean", "commit",
	"merge", "mv", "pull", "rebase", "reset", "restore", "revert", "rm", "stash", "switch",
]);
const GIT_DESTRUCTIVE_WIPE = new Set(["restore", "checkout", "clean", "reset"]);

export interface GitCommandInfo {
	verb: string;
	args: string[];
	repoCwd: string;
	mutates: boolean;
	wipesWorktree: boolean;
	broadAdd: boolean;
	explicitPaths: string[];
}

/** Split a shell command into pipeline/list segments on unquoted `&&`, `||`, `|`, `;`, and `\n`. */
function splitShellSegments(command: string): string[] {
	const segments: string[] = [];
	let current = "";
	let quote: "'" | '"' | null = null;
	for (let i = 0; i < command.length; i++) {
		const ch = command[i];
		if (quote === "'") {
			current += ch;
			if (ch === "'") quote = null;
			continue;
		}
		if (quote === '"') {
			current += ch;
			if (ch === "\\" && i + 1 < command.length) {
				current += command[++i];
			} else if (ch === '"') {
				quote = null;
			}
			continue;
		}
		if (ch === "\\" && i + 1 < command.length) {
			current += ch + command[++i];
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			current += ch;
			continue;
		}
		if ((ch === "&" && command[i + 1] === "&") || (ch === "|" && command[i + 1] === "|")) {
			if (current.trim()) segments.push(current.trim());
			current = "";
			i++;
			continue;
		}
		if (ch === "|" || ch === ";" || ch === "\n") {
			if (current.trim()) segments.push(current.trim());
			current = "";
			continue;
		}
		current += ch;
	}
	if (current.trim()) segments.push(current.trim());
	return segments;
}

/** Tokenize one shell segment respecting single quotes, double quotes, and backslash escapes. */
function tokenizeShellSegment(segment: string): string[] {
	const tokens: string[] = [];
	let current = "";
	let inToken = false;
	let quote: "'" | '"' | null = null;
	for (let i = 0; i < segment.length; i++) {
		const ch = segment[i];
		if (quote === "'") {
			if (ch === "'") quote = null;
			else current += ch;
			continue;
		}
		if (quote === '"') {
			if (ch === "\\" && i + 1 < segment.length) {
				const next = segment[i + 1];
				if (next === '"' || next === "\\" || next === "$" || next === "`" || next === "\n") {
					current += next;
					i++;
				} else {
					current += ch;
				}
			} else if (ch === '"') {
				quote = null;
			} else {
				current += ch;
			}
			continue;
		}
		if (ch === "\\" && i + 1 < segment.length) {
			inToken = true;
			current += segment[++i];
			continue;
		}
		if (ch === "'" || ch === '"') {
			inToken = true;
			quote = ch;
			continue;
		}
		if (/\s/.test(ch)) {
			if (inToken) {
				tokens.push(current);
				current = "";
				inToken = false;
			}
			continue;
		}
		inToken = true;
		current += ch;
	}
	if (inToken) tokens.push(current);
	return tokens;
}

/** Extract ALL mutating git subcommands from a shell command string, tracking simple `cd` updates across segments. */
export function parseGitShellCommands(command: string, cwd: string): GitCommandInfo[] {
	const results: GitCommandInfo[] = [];
	let currentCwd = path.resolve(cwd);
	const segments = splitShellSegments(command);
	for (const seg of segments) {
		const tokens = tokenizeShellSegment(seg);
		if (tokens.length === 0) continue;
		let i = 0;
		while (i < tokens.length && /^[A-Za-z_]\w*=/.test(tokens[i])) i++;
		const cmd = tokens[i] ?? "";
		if (!cmd) continue;
		if (cmd === "cd" && i + 1 < tokens.length) {
			const dest = tokens[i + 1];
			if (dest && !dest.startsWith("-") && !dest.includes("$")) {
				currentCwd = path.resolve(currentCwd, dest);
			}
			continue;
		}
		if (path.basename(cmd) !== "git" || tokens.length < i + 2) continue;
		let repoCwd = currentCwd;
		let j = i + 1;
		while (j < tokens.length && tokens[j].startsWith("-")) {
			const opt = tokens[j];
			if (opt === "-C" && j + 1 < tokens.length) {
				repoCwd = path.resolve(repoCwd, tokens[j + 1]);
				j += 2;
				continue;
			}
			if (["-c", "--git-dir", "--work-tree", "--namespace"].includes(opt)) {
				j += 2;
				continue;
			}
			j++;
		}
		const verb = tokens[j] ?? "";
		if (!verb || verb.startsWith("-")) continue;
		const rest = tokens.slice(j + 1);
		if (!GIT_MUTATORS.has(verb)) continue;

		const dashIdx = rest.indexOf("--");
		const flags = dashIdx >= 0 ? rest.slice(0, dashIdx) : rest.filter((a) => a.startsWith("-"));
		const operands = dashIdx >= 0 ? rest.slice(dashIdx + 1) : rest.filter((a) => !a.startsWith("-"));
		const dryRun = flags.some((f) => f === "--dry-run" || f === "-n" || /^-[A-Za-z]*n/.test(f));

		let wipesWorktree = false;
		if (!dryRun && GIT_DESTRUCTIVE_WIPE.has(verb)) {
			if (verb === "reset" && flags.some((f) => f === "--hard" || f === "--merge")) wipesWorktree = true;
			else if (verb === "clean" && flags.some((f) => f === "--force" || /^-[A-Za-z]*f/.test(f))) wipesWorktree = true;
			else if (verb === "restore" && (!flags.includes("--staged") && !flags.includes("-S") || flags.includes("--worktree") || flags.includes("-W"))) wipesWorktree = true;
			else if (verb === "checkout" && (dashIdx >= 0 || flags.includes("-f") || flags.includes("--force"))) wipesWorktree = true;
		}

		const broadAdd = verb === "add" && !dryRun && (
			flags.some((f) => f === "-A" || f === "--all" || f === "-u" || f === "--update") ||
			operands.some((o) => o === "." || o === "./" || o === ":/" || o === "*")
		);

		const explicitPaths = operands
			.filter((o) => o !== "." && o !== "./" && o !== ":/")
			.map((o) => path.resolve(repoCwd, o));

		results.push({ verb, args: rest, repoCwd, mutates: true, wipesWorktree, broadAdd, explicitPaths });
	}
	return results;
}

/** Return the highest-risk mutating git command in a shell string, if any. */
export function parseGitShellCommand(command: string, cwd: string): GitCommandInfo | undefined {
	const all = parseGitShellCommands(command, cwd);
	return all.find((c) => c.wipesWorktree) ?? all.find((c) => c.broadAdd) ?? all[0];
}

export interface SiblingDirtyOwnership {
	sessionId: string;
	files: string[];
}

export interface GitTrafficDecision {
	action: "allow" | "block" | "pause_once";
	reason?: string;
	causeKey?: string;
	conflicts?: Array<{ sessionId: string; file: string }>;
}

/** Evaluate a single mutating git command against live sibling sessions' claimed/dirty files. */
export function evaluateGitTraffic(
	info: GitCommandInfo,
	siblings: readonly SiblingDirtyOwnership[],
	acknowledgedCauses: ReadonlySet<string>,
): GitTrafficDecision {
	const siblingFiles: Array<{ sessionId: string; file: string }> = [];
	for (const sib of siblings) {
		for (const file of sib.files) {
			const abs = path.resolve(info.repoCwd, file);
			if (pathWithin(info.repoCwd, abs)) siblingFiles.push({ sessionId: sib.sessionId, file: abs });
		}
	}
	if (siblingFiles.length === 0) return { action: "allow" };

	if (info.wipesWorktree) {
		const isRepoWide = info.explicitPaths.length === 0 || info.verb === "reset" || info.verb === "clean";
		const conflicts = isRepoWide
			? siblingFiles
			: siblingFiles.filter(({ file }) => info.explicitPaths.some((target) => file === target || pathWithin(target, file) || pathWithin(file, target)));
		if (conflicts.length > 0) {
			const sample = conflicts.slice(0, 4).map((c) => `${path.relative(info.repoCwd, c.file)} (${c.sessionId.slice(0, 8)})`).join(", ");
			return {
				action: "block",
				conflicts,
				reason: `Blocked \`git ${info.verb}\`: it would discard uncommitted files owned by another live sibling session (${sample}). Restrict the command to your own files instead.`,
			};
		}
	}

	if (info.broadAdd) {
		const causeKey = createHash("sha256")
			.update(`broad-add:${info.repoCwd}:${siblingFiles.map((c) => `${c.sessionId}:${c.file}`).sort().join("|")}`)
			.digest("hex")
			.slice(0, 16);
		if (!acknowledgedCauses.has(causeKey)) {
			const sample = siblingFiles.slice(0, 4).map((c) => `${path.relative(info.repoCwd, c.file)} (${c.sessionId.slice(0, 8)})`).join(", ");
			return {
				action: "pause_once",
				causeKey,
				conflicts: siblingFiles,
				reason: `Paused broad \`git add\`: another live sibling session has uncommitted changes (${sample}). Stage only your own paths with \`git add <file...>\`, or re-run the same command once to proceed intentionally.`,
			};
		}
	}

	return { action: "allow" };
}

/** Evaluate all mutating git commands in a chained shell string; `block` takes priority over `pause_once`. */
export function evaluateGitTrafficAll(
	commands: readonly GitCommandInfo[],
	siblings: readonly SiblingDirtyOwnership[],
	acknowledgedCauses: ReadonlySet<string>,
): GitTrafficDecision {
	let firstPause: GitTrafficDecision | undefined;
	for (const cmd of commands) {
		const decision = evaluateGitTraffic(cmd, siblings, acknowledgedCauses);
		if (decision.action === "block") return decision;
		if (decision.action === "pause_once" && !firstPause) firstPause = decision;
	}
	return firstPause ?? { action: "allow" };
}

export function gitIndexLockPath(repoRoot: string, dir = agentDir()): string {
	const hash = createHash("sha256").update(path.resolve(repoRoot)).digest("hex").slice(0, 16);
	return path.join(dir, "state", "git-locks", `git-${hash}.lock`);
}

/**
 * Acquire a bounded async cross-process lock for mutating git commands on `repoRoot`.
 * Returns a release function (or undefined if the bounded wait elapsed so git never deadlocks).
 */
export async function acquireGitIndexLock(
	repoRoot: string,
	options: { timeoutMs?: number; staleMs?: number; dir?: string; signal?: AbortSignal } = {},
): Promise<(() => void) | undefined> {
	const lockPath = gitIndexLockPath(repoRoot, options.dir);
	const timeoutMs = options.timeoutMs ?? 20_000;
	const staleMs = options.staleMs ?? 30_000;
	const token = `${process.pid}:${randomUUID()}`;
	try { fs.mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 }); } catch { return undefined; }
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		if (options.signal?.aborted) return undefined;
		try {
			fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, at: Date.now(), token }), { flag: "wx", mode: 0o600 });
			let released = false;
			return () => {
				if (released) return;
				released = true;
				try {
					if (fs.readFileSync(lockPath, "utf8").includes(token)) fs.unlinkSync(lockPath);
				} catch { /* already gone */ }
			};
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") return undefined;
			try {
				const stat = fs.lstatSync(lockPath);
				let stale = Date.now() - stat.mtimeMs > staleMs;
				if (!stale && stat.isFile() && stat.size < 4096) {
					try {
						const meta = JSON.parse(fs.readFileSync(lockPath, "utf8")) as { pid?: number; at?: number };
						if (typeof meta.pid === "number" && processIsAlive(meta.pid) === false) stale = true;
						else if (typeof meta.at === "number" && Date.now() - meta.at > staleMs) stale = true;
					} catch {
						if (Date.now() - stat.mtimeMs > 2_000) stale = true;
					}
				}
				if (stale) {
					try { fs.unlinkSync(lockPath); } catch { /* raced */ }
					continue;
				}
			} catch (statErr) {
				if ((statErr as NodeJS.ErrnoException).code === "ENOENT") continue;
			}
			if (Date.now() >= deadline) return undefined;
			try { await delay(30, undefined, { signal: options.signal }); } catch { return undefined; }
		}
	}
}
