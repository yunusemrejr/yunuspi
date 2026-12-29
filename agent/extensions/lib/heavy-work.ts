/**
 * Heavy work on this machine, shared by every harness through the bridge directory
 * (`heavy/`, one small file per running job). A test suite, build, render, install or
 * local model waits a few seconds for its turn and then runs with a note. Load alone
 * never refuses a command, and light commands never wait.
 */
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import { availableParallelism, cpus } from "node:os";
import path from "node:path";
import { writeJsonAtomicDurable } from "./durable-fs.ts";
import { loadHarnessConfig } from "./harness-config.ts";
import { setTimeout as delay } from "node:timers/promises";
import { bridgeRoot, procStartOf } from "./yunusbridge.ts";
import { sampleSystemPressure, type SystemPressureSnapshot } from "./system-pressure.ts";

export type HeavyWhat = "tests" | "build" | "render" | "install" | "model";
export interface HeavyRecord {
	v: 1; harness: string; session: string; pid: number; procStart: string;
	kind: "shell" | "worker"; what: HeavyWhat; label: string; started: number;
}
export interface HeavyHandle {
	/** Name the job's own process once it runs, so the record outlives or ends with it. */
	child(pid: number | undefined): void;
	release(): void;
}

const STALE_MS = 2 * 60 * 60_000;
const SESSION_STALE_MS = 30 * 60_000;
const MAX_FILES = 512;
const MAX_BYTES = 4096;
const FILE = /^[a-z]{2,24}-\d{1,10}-[0-9a-f]{8}\.json$/;
const HEREDOC = /<<-?\s*(['"]?)(\w+)\1[^\n]*\n[\s\S]*?\n\s*\2(?=\n|$)/g;
/** Words in front of the program itself: assignments, `nice -n 10`, `timeout 60`, `env`, `uv run`. */
const PREFIX = /^(?:(?:[A-Za-z_]\w*=\S*|sudo|command|exec|time|nohup|setsid|env|nice(?:\s+-n\s*-?\d+|\s+-\d+)?|ionice(?:\s+-\S+(?:\s+\d)?)*|timeout(?:\s+-\S+)*\s+\S+|npx(?:\s+-\S+)*|bunx|uv\s+run|poetry\s+run)\s+)+/;
const PROGRAMS: ReadonlyArray<readonly [HeavyWhat, RegExp]> = [
	["tests", /^(?:\S*\/)?(?:pytest|jest|vitest|mocha|ctest|tox|phpunit|playwright\s+test|python[\d.]*\s+(?:-\S+\s+)*-m\s+(?:pytest|unittest)|node\s+(?:\S+\s+)*--test|(?:cargo|go|dotnet|swift|flutter|bun|deno)\s+test|(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test\S*|(?:gradle|gradlew|mvn)\s+(?:\S+\s+)*test|run-tests\S*)(?=\s|$)/],
	["build", /^(?:\S*\/)?(?:make|ninja|tsc|webpack|rollup|cmake\s+--build|(?:cargo|go|docker|podman|dotnet|flutter|swift)\s+build|(?:npm|pnpm|yarn|bun)\s+run\s+build\S*|vite\s+build|next\s+build|gradlew?|mvn|wasm-pack)(?=\s|$)/],
	["render", /^(?:\S*\/)?(?:ffmpeg|blender|remotion\s+render|hyperframes\s+render|soffice|libreoffice)(?=\s|$)/],
	["install", /^(?:\S*\/)?(?:(?:npm|pnpm|yarn|bun)\s+(?:ci|install|i|add)|pip[\d.]*\s+install|uv\s+(?:sync|pip\s+install)|cargo\s+install|apt(?:-get)?\s+(?:\S+\s+)*(?:install|upgrade))(?=\s|$)/],
	["model", /^(?:\S*\/)?(?:ollama\s+run|whisper\S*|llama-\S+|vllm)(?=\s|$)/],
];
const ASKS = /\s(?:--version|--help|-V|--dry-run|--collect-only|--list-tests)(?=\s|$)|^\s*(?:make|ninja)\s(?:\S+\s+)*-n(?=\s|$)/;

/** The heavy work a command starts, judged by the programs it runs and not by words in its arguments. */
export function heavyWhat(command: string): HeavyWhat | undefined {
	const bare = command.slice(0, 20_000).replace(HEREDOC, " ").replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, " _ ").replace(/(^|\s)#[^\n]*/g, "$1");
	for (const part of bare.split(/\|\||&&|[;\n|&(){}]+/)) {
		const program = part.trim().replace(/^(?:if|then|do|else|while|until|!)\s+/, "").replace(PREFIX, "");
		if (!program || ASKS.test(` ${program}`)) continue;
		for (const [what, pattern] of PROGRAMS) if (pattern.test(program)) return what;
	}
	return undefined;
}

const setting = (raw: string | undefined, fallback: number, min: number, max: number): number => {
	const value = raw?.trim() ? Number(raw) : Number.NaN;
	return Number.isFinite(value) && value >= min && value <= max ? value : fallback;
};
export function heavyLimits(cores: number, env: NodeJS.ProcessEnv = process.env) {
	let fileEntries: Record<string, { value: unknown; source: string }> = {};
	try {
		const loaded = loadHarnessConfig({ env });
		if (loaded.exists) fileEntries = loaded.entries;
	} catch { /* fall back to env/defaults */ }
	const fileNum = (key: string, allowZero = false): number | undefined => {
		const e = fileEntries[key];
		return e && e.source === "file" && typeof e.value === "number" && (allowZero ? e.value >= 0 : e.value > 0) ? e.value : undefined;
	};
	return {
		heavy: Math.floor(setting(env.PI_HEAVY_MACHINE, fileNum("machine.heavy_limit") ?? Math.max(1, Math.floor(cores / 4)), 1, 64)),
		workers: Math.floor(setting(env.PI_WORKERS_MACHINE, fileNum("machine.worker_limit") ?? 12, 1, 64)),
		loadPerCore: setting(env.PI_LOAD_PER_CORE, fileNum("machine.load_per_core") ?? 1.25, 0.25, 16),
		minFreePct: setting(env.PI_MIN_FREE_MEMORY_PCT, 12, 1, 80),
		waitMs: setting(env.PI_HEAVY_WAIT_S, fileNum("machine.heavy_wait_seconds", true) ?? 20, 0, 300) * 1000,
	};
}

const heavyDir = (env: NodeJS.ProcessEnv = process.env): string => path.join(bridgeRoot(env), "heavy");
function ready(dir: string): boolean {
	try {
		fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
		const info = fs.lstatSync(dir);
		return info.isDirectory() && !info.isSymbolicLink() && (process.getuid === undefined || info.uid === process.getuid());
	} catch { return false; }
}
const alive = (pid: number): boolean => {
	try { process.kill(pid, 0); return true; }
	catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
};

/** Everything registered and still running; stale/dead records are removed, while unknown-shape foreign records are preserved. */
export function liveHeavy(dir = heavyDir(), now = Date.now()): HeavyRecord[] {
	let names: string[];
	try { names = ready(dir) ? fs.readdirSync(dir).filter((name) => FILE.test(name)).slice(0, MAX_FILES) : []; } catch { return []; }
	const out: HeavyRecord[] = [];
	const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
	for (const name of names) {
		const file = path.join(dir, name);
		const ownFile = name.startsWith("yunuspi-");
		const drop = () => { try { fs.unlinkSync(file); } catch { /* gone already */ } };
		let fd: number | undefined;
		try {
			fd = fs.openSync(file, openFlags);
			const info = fs.fstatSync(fd);
			if (!info.isFile() || info.size > MAX_BYTES) {
				if (ownFile) drop();
				continue;
			}
			const raw = fs.readFileSync(fd, "utf8");
			const parsed = JSON.parse(raw) as Partial<HeavyRecord> & { since?: unknown };
			const started = Number.isFinite(parsed?.started)
				? (parsed.started as number)
				: Number.isFinite(parsed?.since)
					? (parsed.since as number)
					: NaN;
			const hasPid = Number.isSafeInteger(parsed?.pid) && (parsed!.pid as number) > 0;
			const knownKind = parsed?.kind === "shell" || parsed?.kind === "worker";
			const knownVersion = parsed?.v === 1 || parsed?.v === undefined;
			const valid = knownVersion && typeof parsed?.harness === "string" && hasPid && Number.isFinite(started) && knownKind;
			if (!valid) {
				// Preserve unknown-shape/newer-version records written by sibling harnesses instead of deleting them.
				if (ownFile) drop();
				continue;
			}
			const pid = parsed.pid as number;
			if (!alive(pid)) { drop(); continue; }
			const start = procStartOf(pid);
			const replaced = Boolean(start && parsed.procStart && start !== parsed.procStart);
			// A worker's file may name only its session's process: renewed while it runs, so an old one is left over.
			const limit = parsed.kind === "worker" && parsed.harness !== "yunuspi" ? SESSION_STALE_MS : STALE_MS;
			if (replaced || now - started > limit) { drop(); continue; }
			out.push({
				v: 1,
				harness: parsed.harness!,
				session: typeof parsed.session === "string" ? parsed.session : "",
				pid,
				...(parsed.procStart ? { procStart: parsed.procStart } : {}),
				kind: parsed.kind!,
				what: (parsed.what ?? "heavy") as HeavyWhat,
				label: String(parsed.label ?? "").replace(/[^\x20-\x7e]/g, " ").slice(0, 80),
				started,
			});
		} catch (error) {
			if (error instanceof SyntaxError) drop();
		} finally {
			if (fd !== undefined) {
				try { fs.closeSync(fd); } catch { /* ignore */ }
			}
		}
	}
	return out;
}

/** Note one running job. The label never carries the command's arguments. */
export function registerHeavy(kind: "shell" | "worker", what: HeavyWhat, options: { session?: string; pid?: number; dir?: string } = {}): HeavyHandle {
	const dir = options.dir ?? heavyDir();
	const name = `yunuspi-${process.pid}-${randomBytes(4).toString("hex")}.json`;
	const started = Date.now();
	let released = false;
	const write = (pid: number) => {
		if (released || !ready(dir)) return;
		const record: HeavyRecord = { v: 1, harness: "yunuspi", session: options.session ?? "", pid, procStart: procStartOf(pid), kind, what, label: kind === "worker" ? "worker" : what, started };
		try { writeJsonAtomicDurable(path.join(dir, name), record, { mode: 0o600, dirMode: 0o700, indent: null, trailingNewline: false }); }
		catch { /* advisory record */ }
	};
	write(options.pid ?? process.pid);
	return {
		child(pid) { if (pid && Number.isSafeInteger(pid)) write(pid); },
		release() { if (released) return; released = true; try { fs.unlinkSync(path.join(dir, name)); } catch { /* gone already */ } },
	};
}

/** Workers of every harness on this machine, against the machine's limit. */
export function machineWorkers(dir = heavyDir(), env: NodeJS.ProcessEnv = process.env): { machine: number; limit: number } {
	return { machine: liveHeavy(dir).filter((record) => record.kind === "worker").length, limit: heavyLimits(1, env).workers };
}

/**
 * The part of the usable processors that is free now, 0 to 1. The load average still remembers a job for minutes after
 * it ended. Idle ticks are compared with the clock, so processors that wait for the disk do not count as free. Those
 * this process may not run on (CPU affinity, a cpuset) are taken as idle ones, so they never make room.
 */
export async function idleShare(sleep: (ms: number) => Promise<unknown>, read: () => { times: { idle: number } }[] = cpus, now: () => number = () => performance.now(), usable = availableParallelism()): Promise<number> {
	const idle = () => read().reduce((sum, cpu) => sum + cpu.times.idle, 0);
	const began = now(), before = idle();
	await sleep(250);
	const elapsed = now() - began;
	if (!(elapsed > 0)) return 0;
	const all = read().length, open = Math.max(1, Math.min(usable, all));
	return Math.min(1, Math.max(0, ((idle() - before) / elapsed - (all - open)) / open));
}

export interface HeavyTurn { handle?: HeavyHandle; note?: string }
/** Waits for a turn when the command is heavy, then registers it. The note says what the machine was busy with. */
export async function heavyTurn(command: string, options: {
	signal?: AbortSignal; dir?: string; cores: number; env?: NodeJS.ProcessEnv;
	sampler?: () => SystemPressureSnapshot; sleep?: (ms: number) => Promise<unknown>; now?: () => number; idle?: () => Promise<number>;
}): Promise<HeavyTurn> {
	const env = options.env ?? process.env;
	const what = env.PI_SYSTEM_PRESSURE === "off" ? undefined : heavyWhat(command);
	if (!what) return {};
	const now = options.now ?? Date.now, began = now();
	const limits = heavyLimits(options.cores, env);
	const sampler = options.sampler ?? (() => sampleSystemPressure());
	const sleep = options.sleep ?? ((ms: number) => delay(ms, undefined, { signal: options.signal }).catch(() => undefined));
	const idle = options.idle ?? (() => idleShare(sleep));
	let blocked = "";
	for (;;) {
		const { metrics } = sampler();
		const loaded = metrics.cpuLoadRatio >= limits.loadPerCore && await idle() < 0.5;
		const others = liveHeavy(options.dir, now()).filter((record) => record.kind === "shell");
		blocked = [
			others.length >= limits.heavy ? `${others.length} heavy ${others.length === 1 ? "job runs" : "jobs run"} already (${others.slice(0, 3).map((record) => `${record.harness} ${record.what} ${Math.max(0, Math.round((now() - record.started) / 60_000))} min`).join(", ")})` : "",
			loaded ? `load ${metrics.cpuLoadRatio.toFixed(1)} per core` : "",
			100 - metrics.memUsedPct < limits.minFreePct ? `${Math.round(100 - metrics.memUsedPct)}% memory free` : "",
		].filter(Boolean).join(", ");
		const left = limits.waitMs - (now() - began);
		if (!blocked || left <= 0 || options.signal?.aborted) break;
		await sleep(Math.min(left, 600 + Math.floor(Math.random() * 300)));
	}
	if (options.signal?.aborted) return {};
	const handle = registerHeavy("shell", what, { dir: options.dir });
	return blocked
		? { handle, note: `[machine busy: ${blocked}. This command started after a ${Math.round((now() - began) / 1000)} s wait; use fewer parallel processes or a smaller piece, and start no second heavy job beside it.]` }
		: { handle };
}
