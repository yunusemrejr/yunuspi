import { forceWindowsProcessTree } from "./pi-background-tasks/src/core/windows-taskkill.ts";
/**
 * Managed Bash — optimistic foreground -> supervised background execution.
 *
 * WHY: the builtin bash tool blocks the agent for the full `timeout` (default
 * 120s injected below, sometimes minutes when the model passes a
 * large explicit timeout). A long command therefore froze the whole session:
 * no partial output, no kill, no parallel work. This extension replaces the
 * bash tool (extension-registered tools override built-ins by name in pi's
 * tool registry) with the SAME builtin tool definition — schema, rendering,
 * truncation, exit-code errors, commandPrefix and PI_* env semantics are all
 * inherited — but keeps the execution layer supervised:
 *
 *   - the user-facing bash tool keeps ordinary blocking/sequential semantics;
 *   - bounded internal captures run under a 4s foreground grace period;
 *   - an internal capture still running -> detached to an in-process job
 *     registry, agent gets a handle and stays in control via `process`;
 *   - `timeout` is a DEADLINE on the managed job (kill at expiry, status
 *     timed_out), never an agent-blocking wait.
 *
 * Jobs are ephemeral to the pi process (no on-disk state anywhere, so no
 * cwd-relative store litter): session_shutdown terminates them, a crashed pi
 * leaves no orphan: detached jobs join the process's owner record, whose
 * reaper kills their process groups when pi dies (lib/process-owner.ts).
 * killProcessTree-equivalent kills the whole detached process group, so child
 * trees die with the job.
 */

import { spawn } from "node:child_process";
import { sampleSystemPressure, waitForSystemCapacity, formatPressureSummary, memoryStarved } from "./lib/system-pressure.ts";
import { guardedCommand } from "./lib/self-mutation-guard.ts";
import { createMountedReadyParser } from "./lib/guard-readiness.ts";
import { ownProcessGroup } from "./lib/process-owner.ts";
import { heavyTurn } from "./lib/heavy-work.ts";
import { observableBackgroundExit } from "./lib/bash-routing.ts";
import { fileSizeLimitPrefix, getDiskLimits, watchDisk } from "./lib/disk-guard.ts";
import { randomBytes } from "node:crypto";
import { accessSync, constants, statSync } from "node:fs";
import { access as fsAccess } from "node:fs/promises";
import { delimiter, resolve } from "node:path";
import { cpus, loadavg } from "node:os";
import type { ExtensionAPI, ShellOutputSource } from "@yunuspi/coding-agent";
import {
	createBashToolDefinition,
	createShellOutputDecoder,
	getShellCommandInvocation,
	getShellConfig,
	waitForChildProcess,
} from "@yunuspi/coding-agent";
import { Type } from "typebox";
import { setTimeout as delay } from "node:timers/promises";

import { choices } from "./lib/tool-schema.ts";
import { CREDENTIAL_MASK, maskCredentials } from "./lib/memory-redaction.ts";
import { createShellWatch, isHeavyCommand, shellWatchEnabled, type WatchJob } from "./lib/shell-watch.ts";
/** Foreground grace period used by bounded internal capture helpers. */
const GRACE_MS = 4000;
/** Inventory and namespace preparation have their own startup budget. */
const GUARD_ADMISSION_MS = 120_000;
/** Node setTimeout() upper bound; delays above this clamp to 1ms (see resolveTimeoutMs). */
const MAX_TIMEOUT_MS = 2_147_483_647;
const MAX_TIMEOUT_SECONDS = MAX_TIMEOUT_MS / 1000;
/** Bounded stdout/stderr tail kept per job (a noisy process cannot blow up memory or context). */
const TAIL_CAP = 16 * 1024;
/** SIGTERM -> SIGKILL escalation delay for agent-initiated kills. */
const KILL_TERM_GRACE_MS = 3000;
/** Finished jobs retained for later inspection; oldest finished job is dropped beyond this. */
const MAX_FINISHED_JOBS = 32;
/** Hard bound for live managed helper processes; finished-job retention is a separate limit. */
export const MAX_ACTIVE_JOBS = 8;
// WHY detected in the shell: the sandbox's PID namespace ends a command's background
// children before Node sees the shell exit, so only bash still sees the job; a command's own EXIT trap replaces this one.
const BACKGROUND_JOB_EXIT_TRAP = `trap '[ -z "$(jobs -pr 2>/dev/null)" ] || echo "[managed bash] A process this command left running in the background (with & or nohup) was stopped when the call returned, so its work did not finish. Start work that must outlive the call with bg_run." >&2' EXIT; `;

/** `( server & )` leaves no job for `jobs` to list, so the written form is what is noticed. */
const SUBSHELL_JOB_EXIT_TRAP = `trap 'echo "[managed bash] A process started as ( ... & ) is stopped when this call returns if it is still running. Start a server or other work that must outlive the call with bg_run." >&2' EXIT; `;
const exitTrap = (command: string) => (/(?<![&|>\\])&\s*\)/.test(command) ? SUBSHELL_JOB_EXIT_TRAP : BACKGROUND_JOB_EXIT_TRAP);

type JobState = "running" | "completed" | "failed" | "timed_out" | "killed";

interface Job {
	id: string;
	pid: number | undefined;
	command: string;
	cwd: string;
	state: JobState;
	startedAt: number;
	/** Last stdout/stderr write (ms epoch); the stale-job watch reads it. */
	lastOutputAt: number;
	endedAt?: number;
	/** Absolute deadline (ms epoch) when a timeout was supplied; undefined = no deadline. */
	deadline?: number;
	/** Requested timeout in seconds, when one exists. */
	timeoutSeconds?: number;
	exitCode?: number | null;
	signal?: NodeJS.Signals | null;
	cancelOutput?: () => void;
	stopWindowsTree?: () => Promise<void>;
	treeCleanup?: Promise<void>;
	treeCleanupPending?: boolean;
	treeCleanupError?: Error;
	out: Tail;
	err: Tail;
}

/** Fixed-capacity byte tail: keeps the most recent `cap` bytes per stream. */
class Tail {
	private buf: Buffer = Buffer.alloc(0);
	private readonly cap: number;
	constructor(cap: number) {
		this.cap = cap;
	}
	append(chunk: Buffer) {
		this.buf =
			this.buf.length === 0
				? Buffer.from(chunk)
				: Buffer.concat([this.buf, chunk]);
		if (this.buf.length > this.cap)
			this.buf = this.buf.subarray(this.buf.length - this.cap);
	}
	text(maxBytes = this.cap): string {
		const b =
			this.buf.length <= maxBytes
				? this.buf
				: this.buf.subarray(this.buf.length - maxBytes);
		return b.toString("utf8");
	}
	get bytes(): number {
		return this.buf.length;
	}
}

const jobs = new Map<string, Job>();
let jobSeq = 0;
/** Stateful windows for the stale-job and load notes; one per process. */
const shellWatch = createShellWatch();
/** Tool results the two shell notes may ride on. */
const SHELL_RESULT_TOOLS = new Set(["bash", "process", "bg_run", "bg_status", "bg_logs"]);
/** Tools whose results can carry command output: the credential mask applies to every one of them. */
const CREDENTIAL_MASKED_TOOLS = new Set([...SHELL_RESULT_TOOLS, "bg_wait"]);

const PYTHON_MISSING_RE = /No module named '?([A-Za-z0-9_.-]+)'?/;
const PYTHON_MODULE_RUN_RE = /\bpython(?:3(?:\.\d+)?)?\s+-m\s+([A-Za-z0-9_.-]+)/;

function executableOnPath(name: string, pathEnv: string | undefined): string | undefined {
	if (!pathEnv) return undefined;
	for (const dir of pathEnv.split(delimiter)) {
		if (!dir) continue;
		const candidate = resolve(dir, name);
		try {
			accessSync(candidate, constants.X_OK);
			if (statSync(candidate).isFile()) return candidate;
		} catch {
			/* missing or not executable here */
		}
	}
	return undefined;
}

/** WHY: `python -m ruff` fails when ruff ships as a command; name the command it should run. */
export function pythonModuleHint(
	command: string,
	outputText: string,
	pathEnv: string | undefined,
): string | undefined {
	const missing = PYTHON_MISSING_RE.exec(outputText);
	if (!missing) return undefined;
	const module = missing[1]!;
	const run = PYTHON_MODULE_RUN_RE.exec(command);
	if (!run || run[1] !== module) return undefined;
	for (const name of new Set([module, module.replace(/_/g, "-")])) {
		const found = executableOnPath(name, pathEnv);
		if (found) {
			return `[hint] \`${name}\` is installed as a command: ${found}. Run \`${name} …\` directly instead of \`python -m ${module}\`.`;
		}
	}
	return undefined;
}

function newJobId(): string {
	return (
		randomBytes(3).toString("hex") + (++jobSeq % 100).toString().padStart(2, "0")
	);
}

/** WHY: detached POSIX children are session+group leaders, so a negative-pid kill reaps the whole tree (same contract as pi's killProcessTree). */
function killTree(pid: number) {
	try {
		process.kill(-pid, "SIGKILL");
	} catch {
		try {
			process.kill(pid, "SIGKILL");
		} catch {
			/* already dead */
		}
	}
}

function stopJobTree(job: Job): void {
	if (job.stopWindowsTree) job.treeCleanup ??= job.stopWindowsTree();
	else if (job.pid) killTree(job.pid);
}

function fmtDuration(ms: number): string {
	const s = ms / 1000;
	if (s < 60) return `${s.toFixed(1)}s`;
	const m = Math.floor(s / 60);
	return `${m}m${Math.round(s % 60)}s`;
}

function oneLine(cmd: string, max = 120): string {
	const line = cmd.split("\n")[0].trim();
	return line.length > max ? `${line.slice(0, max)}…` : line;
}

function stateLabel(job: Job): string {
	const elapsed = fmtDuration((job.endedAt ?? Date.now()) - job.startedAt);
	if (job.treeCleanupPending) return `Process-tree cleanup in progress (${job.state})`;
	if (job.treeCleanupError) return job.treeCleanupError.message;
	switch (job.state) {
		case "running":
			return `running (${elapsed} elapsed)`;
		case "completed":
			return `completed, exit 0, ran ${elapsed}`;
		case "failed":
			return job.signal
				? `failed, terminated by signal ${job.signal} after ${elapsed}`
				: `failed, exit code ${job.exitCode}, ran ${elapsed}`;
		case "timed_out":
			return `timed out (deadline ${job.timeoutSeconds}s), killed after ${elapsed}`;
		case "killed":
			return `killed by agent after ${elapsed}`;
	}
}

function jobSummary(job: Job): string {
	return `${job.id}  ${job.state.padEnd(10)}  pid ${job.pid ?? "?"}  ${fmtDuration((job.endedAt ?? Date.now()) - job.startedAt)}  ${oneLine(job.command, 80)}`;
}

/** Terminate a running job: SIGTERM the group, escalate to SIGKILL, record `killed`. */
function killJob(job: Job, force: boolean): void {
	if (job.state !== "running" || !job.pid) return;
	job.state = "killed";
	job.endedAt = Date.now();
	job.cancelOutput?.();
	if (force || job.stopWindowsTree) {
		stopJobTree(job);
		return;
	}
	try {
		process.kill(-job.pid, "SIGTERM");
	} catch {
		killTree(job.pid);
		return;
	}
	const pid = job.pid;
	setTimeout(() => {
		if (job.state === "killed" && hasLiveProcess(job)) killTree(pid);
	}, KILL_TERM_GRACE_MS).unref();
}

function forgetOldestFinished(): void {
	for (const job of jobs.values()) {
		if (jobs.size <= MAX_FINISHED_JOBS) break;
		// A kill/timeout marks the outcome before the child emits `close`. Keep
		// that entry until its exit code is observed so a live process cannot be
		// evicted and then bypass the active-job bound.
		if (!hasLiveProcess(job)) jobs.delete(job.id);
	}
}

function hasLiveProcess(job: Job): boolean {
	return job.pid !== undefined && job.exitCode === undefined;
}

function activeJobCount(): number {
	let count = 0;
	for (const job of jobs.values()) if (hasLiveProcess(job)) count++;
	return count;
}

function pressureWaitMs(name: string, fallback: number): number {
	const value = Number(process.env[name]);
	return process.env[name] !== undefined && Number.isFinite(value) && value >= 0 ? Math.min(value, 2_147_483_647) : fallback;
}

let managedAdmissionReservations = 0;

export async function waitForManagedBashCapacity(options: {
	signal?: AbortSignal; activeCount?: () => number; pressureSampler?: typeof sampleSystemPressure;
	pressureWaitMs?: number; queueWaitMs?: number; reserve?: boolean;
} = {}): Promise<() => void> {
	const { signal } = options;
	if (signal?.aborted) throw new Error("aborted");
	const sampler = options.pressureSampler ?? sampleSystemPressure;
	const first = process.env.PI_SYSTEM_PRESSURE === "off" ? undefined : sampler();
	if (first?.level === "critical") {
		// Memory running out waits and then refuses. A busy CPU only slows the command, and the load
		// average stays high for a minute after a burst: a short pause lets the burst pass, then it
		// runs (2026-12-13: `npm test` was refused after 10 s with 27 GB of memory free).
		const fallback = memoryStarved(first.metrics) ? 10_000 : 2_000;
		const result = await waitForSystemCapacity({ signal, sampler, maxWaitMs: options.pressureWaitMs ?? pressureWaitMs("PI_BASH_PRESSURE_WAIT_MS", fallback) });
		if (!result.admitted) {
			if (result.reason === "aborted") throw new Error("aborted");
			if (memoryStarved(result.snapshot.metrics)) throw new Error(`Managed bash timed out waiting for ${formatPressureSummary(result.snapshot)}.`);
		}
	}
	const until = Date.now() + (options.queueWaitMs ?? pressureWaitMs("PI_BASH_QUEUE_WAIT_MS", 5_000));
	while ((options.activeCount ?? activeJobCount)() + (options.reserve ? managedAdmissionReservations : 0) >= MAX_ACTIVE_JOBS) {
		if (signal?.aborted) throw new Error("aborted");
		const remaining = until - Date.now();
		if (remaining <= 0) throw new Error(`Managed bash active-job limit reached (${String(MAX_ACTIVE_JOBS)}); inspect or stop a helper with process, or use bg_run for explicit background work.`);
		try { await delay(Math.min(150, remaining), undefined, { signal }); }
		catch (error) { if (signal?.aborted) throw new Error("aborted"); throw error; }
	}
	if (signal?.aborted) throw new Error("aborted");
	if (options.reserve) managedAdmissionReservations++;
	let released = false;
	return () => { if (!released && options.reserve) { released = true; managedAdmissionReservations--; } };
}

function resolveTimeoutMs(timeout: number | undefined): number | undefined {
	if (timeout === undefined) return undefined;
	if (!Number.isFinite(timeout) || timeout <= 0) {
		throw new Error("Invalid timeout: must be a finite number of seconds");
	}
	const timeoutMs = timeout * 1000;
	// WHY parity with pi's resolveTimeoutMs: setTimeout() clamps any delay above
	// 2^31-1 ms down to 1ms, so an un-capped model-supplied timeout would make
	// the deadline fire ~immediately and kill a healthy job. Fail visibly instead.
	if (timeoutMs > MAX_TIMEOUT_MS) {
		throw new Error(`Invalid timeout: maximum is ${MAX_TIMEOUT_SECONDS} seconds`);
	}
	return timeoutMs;
}

/**
 * Managed replacement for pi's local shell operations. Spawns with the same
 * shell config / env / cwd contract. A finite `graceMs` gives a bounded helper
 * a short foreground period before it detaches; `Infinity` preserves the
 * builtin bash tool's ordinary blocking semantics.
 */
function createManagedBashOperations(graceMs = GRACE_MS, cancelGraceMs = 0, showHeavyNote = false) {
	return {
		async exec(command, cwd, { onData, onOutputCancelled, signal, timeout, env }) {
			const timeoutMs = resolveTimeoutMs(timeout);
			if (signal?.aborted) throw new Error("aborted");
			try {
				await fsAccess(cwd, constants.F_OK);
			} catch {
				throw new Error(
					`Working directory does not exist: ${cwd}\nCannot execute bash commands.`,
				);
			}
			// A stop accepted during cwd admission must not launch a new process.
			if (signal?.aborted) throw new Error("aborted");
			const releaseAdmission = await waitForManagedBashCapacity({ signal, reserve: true });
			let heavy: Awaited<ReturnType<typeof heavyTurn>> | undefined;
			let diskLimits!: ReturnType<typeof getDiskLimits>;
			let guarded!: ReturnType<typeof guardedCommand>;
			let child!: ReturnType<typeof spawn>;
			let job!: Job;
			try {
				const shellConfig = getShellConfig();
				// WHY: an unbounded writer (ffmpeg apad) once filled the SSD; cap single files in-shell.
				diskLimits = getDiskLimits();
				const shellCommand = exitTrap(command) + fileSizeLimitPrefix(diskLimits) + command;
				// Windows may send the command on stdin; the guard still reads all of it, as the last argument.
				const invocation = getShellCommandInvocation(shellConfig, shellCommand);
				const commandFromStdin = invocation.input !== undefined;
				guarded = guardedCommand(shellConfig.shell, commandFromStdin ? [...invocation.args, invocation.input!] : invocation.args, { mountedReady: true, cwd });
				// Heavy work of every harness on this machine takes turns; the wait is bounded and the command then runs.
				heavy = await heavyTurn(command, { signal, cores: cpus().length });
				if (signal?.aborted) { heavy.handle?.release(); throw new Error("aborted"); }
				if (heavy.note && showHeavyNote) onData(Buffer.from(`${heavy.note}\n`), "stderr");
				const start = () => spawn(
					guarded.command,
					commandFromStdin ? guarded.args.slice(0, -1) : guarded.args,
					{
						cwd,
						detached: process.platform !== "win32",
						env: env ?? process.env,
						stdio: [commandFromStdin ? "pipe" : "ignore", "pipe", "pipe"],
						windowsHide: true,
					},
				);
				try { child = start(); } catch (error) { heavy.handle?.release(); throw error; }
				if (commandFromStdin) {
					child.stdin?.on("error", () => {});
					child.stdin?.end(invocation.input);
				}

				job = {
					id: newJobId(),
					pid: child.pid,
					command,
					cwd,
					state: "running",
					startedAt: Date.now(),
					lastOutputAt: Date.now(),
					timeoutSeconds: timeout,
					cancelOutput: onOutputCancelled,
					out: new Tail(TAIL_CAP),
					err: new Tail(TAIL_CAP),
				};
				if (process.platform === "win32" && child.pid) {
					const pid = child.pid;
					job.stopWindowsTree = async () => {
						job.treeCleanupPending = true;
						try {
							await forceWindowsProcessTree(pid);
						} catch (error) {
							job.treeCleanupError = new Error(`Process-tree cleanup failed: ${String(error)}`, { cause: error });
							job.err.append(Buffer.from(job.treeCleanupError.message));
							child.kill();
						} finally {
							job.treeCleanupPending = false;
						}
					};
				}
				jobs.set(job.id, job);
				heavy.handle?.child(child.pid);
				forgetOldestFinished(); // WHY: insertion order doubles as recency; keeps the store bounded
				// Every group is recorded at spawn, so a SIGKILL during the foreground grace window still leaves the reaper a record.
				ownProcessGroup(job.pid);
			} finally {
				releaseAdmission();
			}

			let detached = false;
			const readAdmission = guarded.readyStdoutPrefix ? createMountedReadyParser(guarded.readyStdoutPrefix) : undefined;
			let admissionPending = readAdmission !== undefined;
			let admissionTimer: NodeJS.Timeout | undefined;
			let deadlineTimer: NodeJS.Timeout | undefined;
			let graceTimer: NodeJS.Timeout | undefined;
			let cancelTimer: NodeJS.Timeout | undefined;
			const pendingOutput = new Set<Promise<void>>();
			let outputError: unknown;
			const forward = (data: Buffer, source?: ShellOutputSource) => {
				try {
					const pending = onData(data, source);
					if (!pending || typeof pending.then !== "function") return;
					child.stdout?.pause(); child.stderr?.pause();
					const task = Promise.resolve(pending).catch(error => {
						outputError ??= error;
						stopJobTree(job);
						job.cancelOutput?.();
					}).finally(() => {
						pendingOutput.delete(task);
						if (pendingOutput.size === 0) { child.stdout?.resume(); child.stderr?.resume(); }
					});
					pendingOutput.add(task);
				} catch (error) {
					outputError ??= error;
					stopJobTree(job);
					job.cancelOutput?.();
				}
			};

			// Keeps watching after detach: a backgrounded runaway writer is the same danger.
			const stopDiskWatch = watchDisk(cwd, diskLimits, reason => {
				if (job.state !== "running") return;
				job.err.append(Buffer.from(`\n[managed bash] stopped by disk guard: ${reason}\n`));
				if (!detached) outputError ??= new Error(`disk-guard:${reason}`);
				job.state = "failed";
				job.endedAt = Date.now();
				stopJobTree(job);
				job.cancelOutput?.();
			});

			const feed = (data: Buffer) => {
				job.out.append(data);
				job.lastOutputAt = Date.now();
				forward(data, "stdout");
			};
			const feedErr = (data: Buffer) => {
				job.err.append(data);
				job.lastOutputAt = Date.now();
				forward(data, "stderr");
			};
			child.stderr?.on("data", feedErr);
			child.stdout?.on("error", () => {});
			child.stderr?.on("error", () => {});

			// WHY single handler, defined out here: the abort listener must be the SAME
			// function that detach()/onExit() remove — a shadowing duplicate would leak
			// one registered listener per bash call until the session signal fires.
			const handleAbort = () => {
				if (detached) return;
				job.cancelOutput?.();
				if (child.pid) {
					if (!job.stopWindowsTree && !admissionPending && cancelGraceMs > 0) {
						const pid = child.pid;
						try {
							process.kill(-pid, "SIGTERM");
						} catch {
							killTree(pid);
						}
						cancelTimer = setTimeout(() => {
							cancelTimer = undefined;
							killTree(pid);
						}, cancelGraceMs);
						cancelTimer.unref();
					} else stopJobTree(job);
				}
			};

			const detach = () => {
				detached = true;
				job.cancelOutput = undefined;
				signal?.removeEventListener("abort", handleAbort);
				const tail = (t: Tail, name: string) => {
					const text = t.text(2048);
					return `${name} (${t.bytes}B kept): ${text ? `\n${text}` : "(none yet)"}`;
				};
					forward(
					Buffer.from(
						`[managed bash] Still running — detached to background after ${fmtDuration(graceMs)} grace.\n` +
							`  job: ${job.id} · pid ${job.pid} · state: running · elapsed ${fmtDuration(Date.now() - job.startedAt)}` +
							(job.timeoutSeconds === undefined
								? " · deadline: none"
								: ` · deadline: ${job.timeoutSeconds}s`) +
							`\n  cmd: ${oneLine(command)}\n  cwd: ${job.cwd}\n` +
							`  ${tail(job.out, "stdout")}\n  ${tail(job.err, "stderr")}\n` +
							`You are in control: use the \`process\` tool (status / output / wait / kill / list) on job ${job.id}. ` +
							`Do not rerun blindly; do not idle. If the command needs interactive stdin, kill it and restructure.`,
					),
				);
			};

			return await new Promise<{ exitCode: number | null }>((resolve, reject) => {
				let settled = false;
				const cleanup = () => {
					heavy?.handle?.release();
					job.cancelOutput = undefined;
					stopDiskWatch();
					if (admissionTimer) clearTimeout(admissionTimer);
					if (deadlineTimer) clearTimeout(deadlineTimer);
					if (graceTimer) clearTimeout(graceTimer);
					if (cancelTimer) clearTimeout(cancelTimer);
					// One removal for both the foreground and post-detach paths; after the
					// process is done, an abort must never touch a finished job.
					signal?.removeEventListener("abort", handleAbort);
				};
				const onExit = (code: number | null, sig: NodeJS.Signals | null) => {
					cleanup();
					job.exitCode = code;
					job.signal = sig ?? undefined;
					job.endedAt = job.endedAt ?? Date.now();
					// Only the first finalizer names the state; killers (deadline/kill) pre-set it.
					if (job.state === "running") {
						job.state = code === 0 && !sig && !admissionPending ? "completed" : "failed";
					}
					if (detached) return;
					settled = true;
					if (job.treeCleanupError) {
						reject(job.treeCleanupError);
					} else if (outputError) {
						reject(outputError);
					} else if (job.state === "timed_out") {
						reject(new Error(`timeout:${timeout}`));
					} else if (job.state === "killed") {
						reject(new Error(`Command killed (signal ${sig ?? "unknown"})`));
					} else if (signal?.aborted) {
						reject(new Error("aborted"));
					} else if (admissionPending && code === 0) {
						reject(new Error("Harness guard exited before reporting shell admission"));
					} else {
						resolve({ exitCode: code });
					}
				};
				if (signal) {
					if (signal.aborted) handleAbort();
					else signal.addEventListener("abort", handleAbort, { once: true });
				}
				child.once("exit", () => {
					// Shell exit is not process-tree completion (e.g. `sleep 600 &`).
					// Kill only its owned POSIX group, then drain pipes before finalizing.
					// Intentional persistent work belongs in bg_run, not an orphaned `&`.
					// Explicit kill/shutdown already owns SIGTERM → SIGKILL escalation;
					// do not cut short a descendant's promised cleanup grace.
					if (
						child.pid &&
						process.platform !== "win32" &&
						job.state !== "killed" &&
						!(signal?.aborted && cancelGraceMs > 0)
					) {
						try {
							process.kill(-child.pid, "SIGKILL");
						} catch {
							/* group already gone */
						}
					}
				});
				const terminationGracePending = () => cancelTimer !== undefined ||
					(job.state === "killed" && Date.now() - (job.endedAt ?? 0) < KILL_TERM_GRACE_MS);
				waitForChildProcess(child, {
					isOutputBackpressured: () => pendingOutput.size > 0 || terminationGracePending(),
					isCancelled: () => !terminationGracePending() &&
						(Boolean(signal?.aborted) || job.state === "timed_out" || job.state === "killed" || outputError !== undefined),
				}).then(async code => {
					await Promise.all(pendingOutput);
						await job.treeCleanup;
					onExit(code, child.signalCode);
				}).catch((err) => {
					cleanup();
					// WHY a failed spawn must not leave a live job: reject AND settle the job
					// so `process list` can't show an unkillable "running" job (no pid, no
					// exit event ever) and `process remove` will accept it.
					if (job.state === "running") {
						job.state = "failed";
						job.endedAt = Date.now();
					}
					if (job.exitCode === undefined) job.exitCode = null;
					settled = true;
					reject(err);
				});

				const startCommandTimers = () => {
					if (timeoutMs !== undefined) {
						job.deadline = Date.now() + timeoutMs;
						deadlineTimer = setTimeout(() => {
							if (job.state !== "running" || signal?.aborted || outputError) return;
							job.state = "timed_out";
							job.endedAt = Date.now();
							stopJobTree(job);
							job.cancelOutput?.();
						}, timeoutMs);
					}
					// Detach has side effects and starts only once admission is complete.
					if (Number.isFinite(graceMs)) {
						graceTimer = setTimeout(() => {
							if (settled || job.state !== "running" || signal?.aborted || outputError) return;
							detach();
							// The detached command has no final exit code yet.
							resolve({ exitCode: null });
						}, graceMs);
					}
				};
				if (!readAdmission) {
					child.stdout?.on("data", feed);
					startCommandTimers();
					return;
				}
				const failAdmission = (message: string) => {
					if (!admissionPending || outputError || signal?.aborted || job.state !== "running") return;
					outputError = new Error(message);
					stopJobTree(job);
					job.cancelOutput?.();
				};
				admissionTimer = setTimeout(() => failAdmission("Harness write isolation admission timed out before starting the command"), GUARD_ADMISSION_MS);
				child.stdout?.once("error", () => failAdmission("Harness write isolation admission stream failed"));
				child.stdout?.on("data", (chunk: Buffer) => {
					if (!admissionPending) { feed(chunk); return; }
					if (outputError) return;
					const output = readAdmission(chunk);
					if (output === "pending") return;
					if (output === "invalid") {
						failAdmission("Harness write isolation reported invalid shell admission");
						return;
					}
					admissionPending = false;
					clearTimeout(admissionTimer);
					if (!signal?.aborted && job.state === "running") startCommandTimers();
					if (output.length > 0) feed(output);
				});
			});
		},
	} satisfies import("@yunuspi/coding-agent").BashOperations;
}

/** Internal bounded helpers share the bash job registry, shutdown and process-tree cleanup. */
export async function runManagedCommand(
	command: string,
	cwd: string,
	timeout: number,
	signal?: AbortSignal,
	foregroundMs = GRACE_MS,
	cancelGraceMs = 0,
) {
	const decoder = createShellOutputDecoder();
	let output = "";
	let acceptingOutput = true;
	const result = await createManagedBashOperations(
		foregroundMs,
		cancelGraceMs,
	).exec(command, cwd, {
		timeout,
		signal,
		onData(data, source) {
			if (acceptingOutput) output = (output + decoder.append(data, source)).slice(-TAIL_CAP);
		},
	}).finally(() => { acceptingOutput = false; });
	return { ...result, output: (output + decoder.finish()).slice(-TAIL_CAP) };
}

const processSchema = Type.Object({
	action: choices(["list", "status", "output", "wait", "kill", "remove"], "list: internal managed helper jobs. status: one helper's state. output: tail stdout/stderr. wait: block briefly for exit. kill: terminate (SIGTERM→SIGKILL; force=true skips TERM). remove: forget a finished helper. Explicit bg_run tasks use bg_status/bg_logs/bg_kill."),
	id: Type.Optional(
		Type.String({ description: "Job id (required for everything except list)" }),
	),
	force: Type.Optional(
		Type.Boolean({
			description: "kill: immediate SIGKILL instead of TERM→KILL escalation",
		}),
	),
	seconds: Type.Optional(
		Type.Number({ description: "wait: max seconds to wait (default 5, max 30)" }),
	),
	bytes: Type.Optional(
		Type.Number({
			description: "output: max bytes per stream (default 4096, max 16384)",
		}),
	),
});

function getJob(id: string | undefined): Job {
	if (!id) throw new Error("process: job id required");
	const job = jobs.get(id);
	if (!job)
		throw new Error(`Unknown job: ${id}. Use action "list" for current jobs.`);
	return job;
}

function jobStatusText(job: Job): string {
	const lines = [
		`job ${job.id}: ${stateLabel(job)}`,
		`  cmd: ${oneLine(job.command, 160)}`,
		`  pid: ${job.pid ?? "?"} · cwd: ${job.cwd}`,
	];
	if (job.exitCode !== undefined)
		lines.push(
			`  exit: ${job.exitCode ?? "-"}${job.signal ? ` (signal ${job.signal})` : ""}`,
		);
	if (job.deadline !== undefined) {
		lines.push(
			`  deadline: ${job.timeoutSeconds}s total${job.state === "running" ? ` (${fmtDuration(job.deadline - Date.now())} remaining)` : ""}`,
		);
	}
	return lines.join("\n");
}

/** The stale watch reads only these fields; the live Job keeps its tails and timers. */
function watchJobs(): WatchJob[] {
	return [...jobs.values()].map((job) => ({
		id: job.id,
		command: job.command,
		state: job.state,
		startedAt: job.startedAt,
		lastOutputAt: job.lastOutputAt,
	}));
}

function sessionKeyOf(ctx: any): string {
	try {
		return String(ctx?.sessionManager?.getSessionId?.() ?? "");
	} catch {
		return "";
	}
}

function jobDetails(job: Job) {
	return {
		managedJob: {
			id: job.id,
			state: job.state,
			exitCode: job.exitCode ?? null,
			startedAt: job.startedAt,
			endedAt: job.endedAt ?? null,
		},
	};
}

function jobTailText(job: Job, bytes: number, includeStatus = true): string {
	const out = job.out.text(bytes);
	const err = job.err.text(bytes);
	return (
		(includeStatus ? `job ${job.id}: ${stateLabel(job)}\n` : "") +
		`--- stdout (last ${bytes}B of ${job.out.bytes}B kept) ---\n${out || "(empty)"}\n` +
		`--- stderr (last ${bytes}B of ${job.err.bytes}B kept) ---\n${err || "(empty)"}`
	);
}

/** Bounded bash: a call without a valid positive `timeout` gets one before execution (a stuck command can
 * no longer block a session): 120 s for ordinary commands, 180 s for downloads and installs, or the command's own
 * `timeout N` plus ten seconds when that is longer. Explicit positive timeouts stay authoritative. Defaults are not log events: stdout is RPC/JSON framing and command previews can
 * contain credentials. */
const DEFAULT_BASH_TIMEOUT_SECONDS = 120;
const DEFAULT_DOWNLOAD_TIMEOUT_SECONDS = 180;
const DOWNLOAD_COMMAND_RE = /(^|[\s|;&])(wget|curl|git\s+(clone|pull|fetch)|scp|rsync|sftp|npm\s+(install|ci|i)|npx|pnpm\s+(install|add)|yarn\s+(install|add)|pip(\d*)\s+install|uv\s+(pip\s+install|sync|add|tool\s+install)|conda\s+install|mamba\s+install|apt(-get)?\s+(update|install|upgrade|dist-upgrade)|dnf\s+(install|update|upgrade)|yum\s+(install|update|upgrade)|pacman\s+-S|snap\s+install|flatpak\s+install|docker\s+(pull|build|compose\s+pull)|podman\s+(pull|build)|go\s+(get|install)|cargo\s+(install|add|update)|huggingface-cli\s+download|hf\s+download|kaggle\s+(datasets\s+download|competitions\s+download)|gh\s+(repo\s+clone|release\s+download)|gdown|azcopy|gsutil\s+(cp|rsync)|aws\s+s3\s+(cp|sync)|rclone\s+copy)/;
const DURATION_RE = /^(\d+(?:\.\d+)?)([smhd]?)$/;
const DURATION_UNIT_SECONDS: Record<string, number> = { s: 1, m: 60, h: 3600, d: 86400 };
const GRACE_AFTER_INNER_TIMEOUT_SECONDS = 10;
const parseDurationToken = (token: string): number | undefined => {
	const match = DURATION_RE.exec(token);
	if (!match) return undefined;
	const value = Number(match[1]) * DURATION_UNIT_SECONDS[match[2] || "s"];
	return Number.isFinite(value) && value > 0 ? value : undefined;
};
/** Seconds a command's own `timeout N` calls allow in total, 0 without any: the foreground default must not cut a `timeout 900 pytest` at 120 s.
 * A `--kill-after=D` / `-k D` window runs after the duration ends, so it counts too: the outer deadline must not land inside the cleanup.
 * Linear token scan avoids regex backtracking on adversarial flag sequences. */
export function innerTimeoutSeconds(command: string): number {
	const tokens = command.match(/&&|\|\||[;&|()]|[^\s;&|()]+/g);
	if (!tokens) return 0;
	let total = 0;
	let atCommandStart = true;
	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i];
		if (token === ";" || token === "&" || token === "&&" || token === "||" || token === "|" || token === "(" || token === ")") {
			atCommandStart = true;
			continue;
		}
		if (!atCommandStart) continue;
		if (/^\w+=\S*$/.test(token)) continue;
		if (token !== "timeout") {
			atCommandStart = false;
			continue;
		}
		let j = i + 1;
		let killAfter = 0;
		while (j < tokens.length) {
			const opt = tokens[j];
			if (opt === "--") { j++; break; }
			if (opt === "-s" || opt === "--signal") { j += 2; continue; }
			if (opt.startsWith("--signal=") || opt.startsWith("-s")) { j++; continue; }
			if (opt === "-k" || opt === "--kill-after") {
				const parsed = j + 1 < tokens.length ? parseDurationToken(tokens[j + 1]) : undefined;
				if (parsed !== undefined) killAfter = parsed;
				j += 2;
				continue;
			}
			if (opt.startsWith("--kill-after=")) {
				const parsed = parseDurationToken(opt.slice("--kill-after=".length));
				if (parsed !== undefined) killAfter = parsed;
				j++;
				continue;
			}
			if (/^--?[a-z-]+$/.test(opt)) { j++; continue; }
			break;
		}
		if (j < tokens.length) {
			const duration = parseDurationToken(tokens[j]);
			if (duration !== undefined && j + 1 < tokens.length && !/^(?:&&|\|\||[;&|()])$/.test(tokens[j + 1])) {
				total += duration + killAfter;
			}
			i = j;
		}
		atCommandStart = false;
	}
	return Number.isFinite(total) ? total : 0;
}
const positiveSeconds = (value: unknown): number | undefined => {
	const parsed = typeof value === "number" ? value : typeof value === "string" ? Number(value.trim()) : NaN;
	return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
};

export default function (pi: ExtensionAPI) {
	// Keep the user-facing builtin bash sequential. Internal bounded helpers
	// call runManagedCommand and intentionally opt into the supervised registry.
	const operations = createManagedBashOperations(Number.POSITIVE_INFINITY, 0, true);
	/** Load sampled when a heavy command started, by tool call id; cleared at its result. */
	const pendingLoad = new Map<string, { load: number; cores: number }>();
	const register = (cwd: string) => {
		const def = createBashToolDefinition(cwd, { operations });
		def.description =
			"Run a bash command in the working directory and wait for it to finish, bounded by `timeout` (default 120 seconds, 180 for downloads). Returns stdout and stderr, by default the last 2000 lines or 50KB; when output is cut, the full text is saved and its path given. Long-running work belongs in bg_run.";
		pi.registerTool(def);
	};
	register(process.cwd());
	pi.on("tool_call", (event: any) => {
		if (event.toolName === "bg_run") {
			const command = observableBackgroundExit(event.input?.command);
			if (command) event.input.command = command;
		}
		// Sample load when a shell command starts: its result may come minutes
		// later, when the number says nothing about how the machine looked then.
		if (event.toolName === "bash" || event.toolName === "bg_run") {
			try {
				if (shellWatchEnabled() && event.toolCallId) {
					const command = typeof event.input?.command === "string" ? event.input.command : "";
					if (command && isHeavyCommand(command)) {
						if (pendingLoad.size >= 64) pendingLoad.delete(pendingLoad.keys().next().value!);
						pendingLoad.set(String(event.toolCallId), { load: loadavg()[0], cores: cpus().length });
					}
				}
			} catch {
				/* the load guard never changes a call */
			}
		}
		if (event.toolName !== "bash") return;
		// Models pass bg_run's arguments to bash; the bash schema keeps the
		// unknown keys, so refuse before anything runs instead of letting the
		// call run unbounded in the foreground and die at the default timeout.
		// Some models write the flag as the text "true".
		const asked = (flag: unknown) => flag === true || flag === "true";
		if (asked(event.input?.run_in_background) || asked(event.input?.background))
			return {
				block: true,
				reason:
					"bash has no run_in_background. Start a long command with bg_run({ command, name }): it returns at once and reports when the command finishes. To keep it in the foreground, pass timeout in seconds.",
			};
		const command = String(event.input.command ?? "");
		const fallback = DOWNLOAD_COMMAND_RE.test(command) ? DEFAULT_DOWNLOAD_TIMEOUT_SECONDS : DEFAULT_BASH_TIMEOUT_SECONDS;
		const inner = innerTimeoutSeconds(command);
		event.input.timeout = positiveSeconds(event.input.timeout) ?? (inner > 0 ? Math.min(MAX_TIMEOUT_SECONDS, Math.max(fallback, inner + GRACE_AFTER_INNER_TIMEOUT_SECONDS)) : fallback);
	});
	// Short notes ride on shell results. Every read is guarded: a failure
	// here must leave the result as the tool produced it, apart from the credential mask.
	pi.on("tool_result", (event: any, ctx: any) => {
		// A config dump or an env listing must not carry a credential into the model's context or the transcript,
		// so the masked text is what the result keeps even when a note below fails.
		let content: any[] | undefined = Array.isArray(event?.content) ? event.content : undefined;
		let masked = false;
		try {
			const name = String(event?.toolName ?? "");
			const lines: string[] = [];
			if (CREDENTIAL_MASKED_TOOLS.has(name) && content)
				content = content.map((block: any) => {
					const text = block?.type === "text" && typeof block.text === "string" ? maskCredentials(block.text) : undefined;
					if (text === undefined || text === block.text) return block;
					masked = true;
					return { ...block, text };
				});
			if (masked) lines.push(`[managed bash] Credential-like values in this output are shown as ${CREDENTIAL_MASK}; the files and variables themselves are unchanged.`);
			const withLines = () =>
				lines.length
					? { content: [...(content ?? []), ...lines.map((text) => ({ type: "text" as const, text }))] }
					: undefined;
			if (name === "bash" && event?.isError === true) {
				const command = typeof event?.input?.command === "string" ? event.input.command : "";
				const output = Array.isArray(event?.content)
					? event.content.map((block: any) => (block?.type === "text" ? String(block.text ?? "") : "")).join("\n")
					: "";
				const hint = pythonModuleHint(command, output, process.env.PATH);
				if (hint) lines.push(hint);
			}
			if (!shellWatchEnabled() || !SHELL_RESULT_TOOLS.has(name)) return withLines();
			const now = Date.now();
			const sessionKey = sessionKeyOf(ctx);
			const input = event?.input as Record<string, unknown> | undefined;
			// A job the model just inspected in this call is not told back to it.
			const asked = typeof input?.id === "string" ? [input.id] : [];
			if ((name === "bash" || name === "bg_run") && typeof event?.toolCallId === "string") {
				const sampled = pendingLoad.get(event.toolCallId);
				pendingLoad.delete(event.toolCallId);
				if (sampled) {
					const note = shellWatch.loadNote({ now, load: sampled.load, cores: sampled.cores, sessionKey });
					if (note) lines.push(note);
				}
			}
			lines.push(...shellWatch.staleNotes({ now, jobs: watchJobs(), askedJobIds: asked }));
			return withLines();
		} catch {
			return masked ? { content } : undefined;
		}
	});
	pi.on("session_start", (_event, ctx) => {
		const cwd = (ctx as { cwd?: unknown }).cwd;
		register(typeof cwd === "string" ? cwd : process.cwd());
	});
	pi.on("session_shutdown", () => {
		for (const job of jobs.values()) {
			if (job.state === "running" && job.pid) {
				job.state = "killed";
				job.endedAt = Date.now();
				job.cancelOutput?.();
				if (job.stopWindowsTree) {
					stopJobTree(job);
					continue;
				}
				try {
					process.kill(-job.pid, "SIGTERM");
				} catch {
					/* gone */
				}
				const pid = job.pid;
				setTimeout(() => {
					if (job.state === "killed" && hasLiveProcess(job)) killTree(pid);
				}, 800).unref();
			}
		}
	});

	pi.registerTool({
		name: "process",
		label: "process",
		description:
			"Manage supervised helper commands created by internal managed-bash captures. These jobs use the process registry; explicit bg_run tasks belong to bg_status/bg_logs/bg_kill and never appear here. Use this tool to inspect, wait for, or terminate a helper instead of rerunning commands blindly.",
		parameters: processSchema,
		async execute(_id, args, signal) {
			signal?.throwIfAborted();
			const { action, id, force, seconds, bytes } = args;
			if (action === "list") {
				const all = [...jobs.values()];
				if (all.length === 0)
					return {
						content: [{ type: "text", text: "No managed jobs." }],
						details: {},
					};
				const running = all.filter((j) => j.state === "running");
				const finished = all.filter((j) => j.state !== "running").reverse();
				const lines = [...running, ...finished].map(jobSummary);
				return {
					content: [{ type: "text", text: `Managed jobs:\n${lines.join("\n")}` }],
					details: {},
				};
			}
			const job = getJob(id);
			switch (action) {
				case "status":
					return {
						content: [{ type: "text", text: jobStatusText(job) }],
						details: jobDetails(job),
					};
				case "output": {
					const limit = Math.min(Math.max(bytes ?? 4096, 1), TAIL_CAP);
					return {
						content: [{ type: "text", text: jobTailText(job, limit) }],
						details: jobDetails(job),
					};
				}
				case "wait": {
					const max = Math.min(Math.max(seconds ?? 5, 0.1), 30);
					const until = Date.now() + max * 1000;
					while (hasLiveProcess(job) && Date.now() < until) {
						await delay(200, undefined, { signal: signal ?? undefined });
					}
					const live = hasLiveProcess(job);
					return {
						content: [
							{
								type: "text",
								text:
									live
										? `${jobStatusText(job)}\nStill running — use output to inspect progress or kill to stop it.`
										: `${jobStatusText(job)}\n--- tail ---\n${jobTailText(job, 4096, false)}`,
							},
						],
						details: jobDetails(job),
					};
				}
				case "kill": {
					if (job.state !== "running")
						return {
							content: [
								{ type: "text", text: `Job ${job.id} already finished: ${job.state}.` },
							],
							details: {},
						};
					killJob(job, force === true);
					await job.treeCleanup;
					// WHY wait on exitCode, not `job.state === "killed"`: killJob mutates
					// state through a call TS control flow can't see through, so the state
					// comparison was a false TS2367. exitCode is the actual "process exited"
					// signal we're polling for; runtime behavior is unchanged.
					const until = Date.now() + 2000;
					while (job.exitCode === undefined && Date.now() < until) {
						await delay(100, undefined, { signal: signal ?? undefined });
					}
					return {
						content: [{ type: "text", text: jobStatusText(job) }],
						details: {},
					};
				}
				case "remove": {
					if (hasLiveProcess(job))
						throw new Error(`Job ${job.id} is still live — wait for its process to exit before removing it.`);
					jobs.delete(job.id);
					return {
						content: [
							{
								type: "text",
								text: `Removed job ${job.id} (${job.state}, exit ${job.exitCode ?? "-"}).`,
							},
						],
						details: {},
					};
				}
				default:
					throw new Error(`process: unknown action "${action as string}"`);
			}
		},
	});
}
