import { addUsageCost, finalizeChildUsage } from "../../shared/cost-accounting.ts";
import { recordChild } from "../shared/nothing-left-running.ts";
import { trackSessionChild } from "../shared/session-children.ts";
import { spawn, type ChildProcessByStdio } from "node:child_process";
import type { Readable } from "node:stream";
import { INTERCOM_DETACH_REQUEST_EVENT, INTERCOM_DETACH_RESPONSE_EVENT } from "../../shared/types.ts";
import { getPiSpawnCommand } from "../shared/pi-spawn.ts";
import { acquireChildAdmission } from "../shared/child-admission.ts";
import { createJsonlWriter } from "../../shared/jsonl-writer.ts";
import { attachPostExitStdioGuard, trySignalChild } from "../../shared/post-exit-stdio-guard.ts";
import { cleanupTempDir } from "../shared/pi-args.ts";
import { readRuntimeAcknowledgedExtensions } from "../shared/runtime-acknowledged-extensions.ts";
import { readChildToolDiagnosticError } from "../shared/tool-availability.ts";
import { createBoundedByteTail, createBoundedLineReader, formatProtocolOutputLimit, MAX_CHILD_STDERR_BYTES, PI_AGGREGATE_EVENT_PROJECTOR, type ProtocolOutputLimit } from "../shared/child-protocol.ts";
import { DISPATCHED_DURATION_MS, ASSISTANT_RESPONSE_PENDING, type AttemptShared, type PreparedLaunch } from "./attempt-launch.ts";
import { appendRecentOutput, type AttemptUpdates } from "./attempt-updates.ts";
import { createAttemptActivity } from "./attempt-activity.ts";
import { resolveAttemptTimeout, createAttemptTimeouts } from "./attempt-timeouts.ts";
import { HARD_KILL_MS, createChildSettlement } from "./attempt-settlement.ts";
import { type AttemptSeen, createAttemptEvents } from "./attempt-events.ts";

/** Runs one child to its end: streams, deadlines, stop and interrupt signals, and detach. */
export function runChildProcess({ context, tempDir, toolDiagnosticPath, runtimeAcknowledgedExtensionsPath, childWatchdog, resolvedThinking, expectedModelForVerification }: PreparedLaunch, input: {
	runtimeCwd: string;
	shared: AttemptShared;
	spawnSpec: ReturnType<typeof getPiSpawnCommand>;
	spawnEnv: NodeJS.ProcessEnv;
	lease: Extract<Awaited<ReturnType<typeof acquireChildAdmission>>, { kind: "admitted" }>["lease"];
	deadlineAt: number | undefined;
	runTimeout: ReturnType<typeof resolveAttemptTimeout>;
	updates: AttemptUpdates;
	releaseBeforeLaunch: (error: string) => void;
}) {
	const { agent, options, result, progress, startTime } = context;
	const { runtimeCwd, shared, spawnSpec, spawnEnv, lease, deadlineAt, runTimeout, updates, releaseBeforeLaunch } = input;
	const { controlConfig, fireUpdate } = updates;
	const seen: AttemptSeen = { observedMutationAttempt: false, structuredOutputToolInvoked: false, intercomStarted: false };
	let interruptedByControl = false;
	let abortedBySignal = options.signal?.aborted === true;
	let toolAvailabilityError: string | undefined;
	let afterCompaction = () => false;
	return new Promise<{ exitCode: number; interruptedByControl: boolean; abortedBySignal: boolean; toolAvailabilityError: string | undefined; afterCompactionSettlement: boolean; seen: AttemptSeen }>((resolve) => {
		const done = (exitCode: number) => resolve({ exitCode, interruptedByControl, abortedBySignal, toolAvailabilityError, afterCompactionSettlement: afterCompaction(), seen });
		let proc: ChildProcessByStdio<null, Readable, Readable>;
		const dispatchedAt = performance.now();
		try {
			proc = spawn(spawnSpec.command, spawnSpec.args, {
				cwd: options.cwd ?? runtimeCwd,
				env: spawnEnv,
				stdio: ["ignore", "pipe", "pipe"],
				detached: process.platform !== "win32",
				windowsHide: true,
			});
		} catch (error) {
			releaseBeforeLaunch(error instanceof Error ? error.message : String(error));
			done(1);
			return;
		}
		trackSessionChild(options.parentSessionId, proc);
		if (proc.pid) lease.markChild(proc.pid);
		if (proc.pid) proc.once("close", recordChild({ kind: "foreground", pid: proc.pid, group: process.platform !== "win32" }));
		proc.once("spawn", () => {
			try { shared.onLaunch(); options.onProcessStarted?.(); } catch { /* Observability cannot alter child execution. */ }
		});
		const jsonlWriter = createJsonlWriter(shared.jsonlPath, proc.stdout);
		let processClosed = false;
		let lifecycleFinished = false;
		let detached = false;
		let removeAbortListener: (() => void) | undefined;
		let removeInterruptListener: (() => void) | undefined;
		let activityTimer: NodeJS.Timeout | undefined;
		let protocolHardKillTimer: NodeJS.Timeout | undefined;
		let abortHardKillTimer: NodeJS.Timeout | undefined;
		let childExited = false;
		const isOver = () => processClosed || lifecycleFinished;
		const settlement = createChildSettlement(context, { proc, childWatchdog, isOver, isChildExited: () => childExited, hasAssistantError: () => Boolean(seen.assistantError), fireUpdate });
		afterCompaction = settlement.afterCompaction;
		const activity = createAttemptActivity(context, resolvedThinking, updates);
		const timeouts = createAttemptTimeouts(context, { proc, deadlineAt, isOver, isInterrupted: () => interruptedByControl, fireUpdate });
		const events = createAttemptEvents(context, { shared, expectedModel: expectedModelForVerification, seen, jsonlWriter, settlement, activity, timeouts, fireUpdate });

		const detachForeground = (reason: string): boolean => {
			if (detached || isOver() || options.signal?.aborted) return false;
			const receipt = updates.detachReceipt(reason);
			// The attempt is not detached until the outer coordinator has accepted and
			// synchronously published the receipt. A persistence/callback failure must
			// leave this attempt attached and abortable rather than orphaning it.
			let accepted = false;
			try {
				accepted = options.onDetachReceipt?.(receipt) === true;
			} catch {
				return false;
			}
			if (!accepted) return false;
			detached = true;
			return true;
		};

		const unsubscribeIntercomDetach = options.intercomEvents?.on?.(INTERCOM_DETACH_REQUEST_EVENT, (payload) => {
			if (!options.allowIntercomDetach || processClosed) return;
			if (!payload || typeof payload !== "object") return;
			const event = payload as { requestId?: unknown; runId?: unknown; agent?: unknown; childIndex?: unknown };
			const requestId = event.requestId;
			if (typeof requestId !== "string" || requestId.length === 0) return;
			const hasRoute = event.runId !== undefined || event.agent !== undefined || event.childIndex !== undefined;
			if (hasRoute) {
				if (typeof event.runId === "string" && event.runId !== options.runId) return;
				if (typeof event.agent === "string" && event.agent !== agent.name) return;
				if (typeof event.childIndex === "number" && event.childIndex !== (options.index ?? 0)) return;
			} else if (!seen.intercomStarted) return;
			const accepted = detachForeground("intercom coordination");
			options.intercomEvents?.emit(INTERCOM_DETACH_RESPONSE_EVENT, { requestId, accepted, runId: options.runId, agent: agent.name, childIndex: options.index ?? 0 });
		});

		const finish = (code: number) => {
			if (lifecycleFinished) return;
			lifecycleFinished = true;
			result[DISPATCHED_DURATION_MS] = performance.now() - dispatchedAt;
			const pendingAssistant = result[ASSISTANT_RESPONSE_PENDING];
			if (pendingAssistant) addUsageCost(result.usage, undefined, pendingAssistant.provider, pendingAssistant.model);
			finalizeChildUsage(result.usage);
			settlement.clear();
			clearStdioGuard();
			timeouts.clearRun();
			timeouts.clearTools();
			clearTimeout(protocolHardKillTimer);
			clearTimeout(abortHardKillTimer);
			clearInterval(activityTimer);
			unsubscribeIntercomDetach?.();
			removeAbortListener?.();
			removeInterruptListener?.();
			lease.release();
			done(code);
		};

		fireUpdate();
		if (controlConfig.enabled || options.onUpdate) {
			activityTimer = setInterval(() => {
				if (isOver()) {
					return;
				}
				activity.update(Date.now());
				fireUpdate();
			}, 1000);
			activityTimer.unref?.();
		}

		timeouts.startRun(runTimeout);

		const stderrTail = createBoundedByteTail();
		const failProtocol = (limit: ProtocolOutputLimit): void => {
			if (result.protocolError) return;
			result.protocolError = limit;
			result.error = formatProtocolOutputLimit(limit);
			progress.status = "failed";
			progress.error = result.error;
			progress.durationMs = Date.now() - startTime;
			fireUpdate();
			if (!childExited) {
				trySignalChild(proc, "SIGTERM");
				protocolHardKillTimer = setTimeout(() => {
					if (!childExited) trySignalChild(proc, "SIGKILL");
				}, 3000);
				protocolHardKillTimer.unref?.();
			}
		};
		const stdoutReader = createBoundedLineReader({
			oversizedLineProjector: PI_AGGREGATE_EVENT_PROJECTOR,
			onLine: events.processLine,
			onLimit: failProtocol,
		});
		const stderrReader = createBoundedLineReader({
			stream: "stderr",
			maxPendingLineBytes: MAX_CHILD_STDERR_BYTES,
			onLine: (line) => shared.transcriptWriter?.writeStderrLine(line),
			onLimit: (limit) => shared.transcriptWriter?.writeStderrLine(formatProtocolOutputLimit(limit)),
		});

		const clearStdioGuard = attachPostExitStdioGuard(proc, { idleMs: 2000, hardMs: 8000 });
		proc.stdout.on("data", (chunk: Buffer) => stdoutReader.push(chunk));
		proc.stderr.on("data", (chunk: Buffer) => {
			stderrTail.push(chunk);
			stderrReader.push(chunk);
			shared.orcaProgressTab?.append(chunk.toString("utf-8"));
		});
		proc.on("exit", () => {
			childExited = true;
			settlement.clearDrain();
		});
		const sealStreams = () => {
			processClosed = true;
			updates.close();
			settlement.clearDrain();
			clearStdioGuard();
			void jsonlWriter.close().catch(() => {
				// JSONL artifact flush is best effort.
			});
		};
		const drainStreams = () => {
			cleanupTempDir(tempDir);
			stdoutReader.end();
			stderrReader.end();
		};
		proc.on("close", (code, signal) => {
			if (lifecycleFinished) return;
			sealStreams();
			const toolDiagnosticError = readChildToolDiagnosticError(toolDiagnosticPath);
			toolAvailabilityError = toolDiagnosticError;
			result.runtimeAcknowledgedExtensions = readRuntimeAcknowledgedExtensions(runtimeAcknowledgedExtensionsPath);
			drainStreams();
			const finalCode = settlement.readExit(code, signal, {
				toolDiagnosticError,
				assistantError: seen.assistantError,
				abortedBySignal,
				stderr: stderrTail.text(),
				rawStdout: events.rawStdout(),
			});
			finish(finalCode);
		});
		proc.on("error", (error) => {
			if (lifecycleFinished) return;
			sealStreams();
			drainStreams();
			if (!result.error) {
				result.error = error instanceof Error ? error.message : String(error);
			}
			finish(1);
		});

		if (options.signal) {
			const kill = () => {
				if (isOver()) return;
				if (!settlement.claimStopAsDrain()) abortedBySignal = true;
				trySignalChild(proc, "SIGTERM");
				// ChildProcess.killed records successful signal delivery, not exit.
				// A child may handle SIGTERM and remain alive; only lifecycle events
				// prove it no longer needs the bounded hard-kill fallback.
				abortHardKillTimer = setTimeout(() => {
					if (!childExited && !isOver()) trySignalChild(proc, "SIGKILL");
				}, HARD_KILL_MS);
				abortHardKillTimer.unref?.();
			};
			if (options.signal.aborted) kill();
			else {
				options.signal.addEventListener("abort", kill, { once: true });
				removeAbortListener = () => options.signal?.removeEventListener("abort", kill);
			}
		}

		if (options.interruptSignal) {
			const interrupt = () => {
				if (isOver()) return;
				if (result.timedOut) return;
				interruptedByControl = true;
				timeouts.clearRun();
				timeouts.clearTools();
				progress.status = "running";
				progress.durationMs = Date.now() - startTime;
				result.interrupted = true;
				result.finalOutput = "Interrupted. Waiting for explicit next action.";
				progress.activityState = undefined;
				fireUpdate();
				trySignalChild(proc, "SIGINT");
				setTimeout(() => {
					if (isOver()) return;
					trySignalChild(proc, "SIGTERM");
				}, 1000).unref?.();
			};
			if (options.interruptSignal.aborted) interrupt();
			else {
				options.interruptSignal.addEventListener("abort", interrupt, { once: true });
				removeInterruptListener = () => options.interruptSignal?.removeEventListener("abort", interrupt);
			}
		}

		// Publish only after every callback and cleanup guard captured by detach or
		// later lifecycle events has initialized. Consumers may invoke synchronously.
		try {
			options.onDetachReady?.((reason = "user request") => detachForeground(reason));
		} catch (error) {
			// A consumer callback is advisory. Keep the child attached and observable
			// rather than rejecting this attempt and orphaning its live process.
			appendRecentOutput(progress, [`Foreground detach callback failed: ${error instanceof Error ? error.message : String(error)}`]);
		}
	});
}
