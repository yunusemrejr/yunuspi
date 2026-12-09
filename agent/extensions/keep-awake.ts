/**
 * Keep awake: while an agent turn runs the machine must not suspend or idle, or the turn dies
 * with the network. The hold is a helper process that takes a logind inhibitor (Linux) or a
 * power assertion (macOS) and exits by itself when YunusPi does; this extension only starts it
 * with the turn and ends it a minute after the session goes idle. A closed lid still suspends
 * the machine: nothing here blocks it. YUNUSPI_KEEP_AWAKE=0 switches the hold off.
 */
import { spawn as nodeSpawn } from "node:child_process";
import { sessionObservability } from "./lib/session-observability.ts";

/** How long the hold outlives the end of a turn, so back-to-back turns reuse one helper. */
export const RELEASE_DELAY_MS = 60_000;

export interface HoldProcess {
	kill(signal?: NodeJS.Signals): boolean;
	on(event: "error" | "exit", listener: (error?: NodeJS.ErrnoException) => void): unknown;
	unref(): void;
}

export interface KeepAwakeDeps {
	platform: NodeJS.Platform;
	pid: number;
	spawn(command: string, args: string[]): HoldProcess;
	setTimer(callback: () => void, ms: number): unknown;
	clearTimer(handle: unknown): void;
	/** Called once, when the helper program is missing or cannot start. */
	unavailable(reason: string): void;
}

export function holdCommand(platform: NodeJS.Platform, pid: number): { command: string; args: string[] } | undefined {
	if (platform === "linux") {
		return { command: "systemd-inhibit", args: ["--what=sleep:idle", "--mode=block", "--who=YunusPi", "--why=an agent turn is running", "tail", `--pid=${pid}`, "-f", "/dev/null"] };
	}
	if (platform === "darwin") return { command: "caffeinate", args: ["-i", "-w", String(pid)] };
	return undefined;
}

/**
 * Starts the helper in its own process group and signals the whole group: on Linux the hold is
 * `systemd-inhibit` running `tail`, and a signal to `systemd-inhibit` alone may leave `tail` behind.
 * Where the group cannot be signalled the helper itself is.
 */
export function spawnHold(command: string, args: string[], spawn: typeof nodeSpawn = nodeSpawn): HoldProcess {
	const child = spawn(command, args, { detached: true, stdio: "ignore" });
	return {
		kill(signal: NodeJS.Signals = "SIGTERM") {
			if (process.platform !== "win32" && child.pid !== undefined) {
				try { process.kill(-child.pid, signal); return true; } catch { /* no such group: fall back to the helper */ }
			}
			return child.kill(signal);
		},
		on: (event, listener) => (event === "error" ? child.on("error", listener) : child.on("exit", () => listener())),
		unref: () => child.unref(),
	};
}

export function createKeepAwake(deps: KeepAwakeDeps) {
	let child: HoldProcess | undefined;
	let timer: unknown;
	let held = false;
	let broken = false;
	const stop = () => {
		if (timer !== undefined) deps.clearTimer(timer);
		timer = undefined;
		const old = child;
		child = undefined;
		try { old?.kill("SIGTERM"); } catch { /* it already exited */ }
	};
	const start = () => {
		const command = holdCommand(deps.platform, deps.pid);
		if (child || broken || !command) return;
		try {
			const process = deps.spawn(command.command, command.args);
			child = process;
			process.on("error", (error) => {
				if (child === process) child = undefined;
				broken = true;
				deps.unavailable(error?.code === "ENOENT" ? "missing" : "spawn-failed");
			});
			process.on("exit", () => { if (child === process) child = undefined; });
			process.unref();
		} catch {
			broken = true;
			deps.unavailable("spawn-failed");
		}
	};
	return {
		/** A turn started. */
		acquire() {
			if (timer !== undefined) deps.clearTimer(timer);
			timer = undefined;
			held = true;
			start();
		},
		/** The session went idle: the hold ends after the delay unless a turn starts first. */
		release() {
			if (!held) return;
			held = false;
			timer = deps.setTimer(stop, RELEASE_DELAY_MS);
		},
		/** The session ended. */
		dispose() { held = false; stop(); },
		get active() { return child !== undefined; },
	};
}

export default function keepAwakeExtension(pi: any) {
	if (process.env.YUNUSPI_KEEP_AWAKE === "0") return;
	const hold = createKeepAwake({
		platform: process.platform,
		pid: process.pid,
		spawn: spawnHold,
		setTimer: (callback, ms) => { const handle = setTimeout(callback, ms); handle.unref(); return handle; },
		clearTimer: (handle) => clearTimeout(handle as NodeJS.Timeout),
		unavailable: (reason) => {
			try { sessionObservability()[Symbol.for("yunus-pi.health.v1")]?.("keepawake.unavailable", { reason }); } catch { /* visibility only */ }
		},
	});
	pi.on("agent_start", () => hold.acquire());
	pi.on("agent_end", () => hold.release());
	pi.on("session_shutdown", () => hold.dispose());
}
