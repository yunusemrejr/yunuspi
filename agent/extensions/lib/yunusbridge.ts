/**
 * Yunus bridge: live YunusPi, Basic Pi, Makorin, OGPI, yunusclaude, yunusantigravity and yunuscodex sessions in one workspace see
 * each other and exchange short text messages. The protocol is docs/BRIDGE.md. Each harness
 * implements it on its own, so directory names, file layout, atomic writes and
 * the liveness rules here must stay identical to that document.
 *
 * Nothing here talks to the model: the caller turns a received message into a session message.
 */
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { renameReplacing } from "@yunuspi/coding-agent/platform-fs";
import { redactSecrets } from "./memory-redaction.ts";

export const HARNESSES = ["yunuspi", "yunusclaude", "yunusantigravity", "yunuscodex", "ogpi", "makorin", "basicpi"] as const;
export type Harness = (typeof HARNESSES)[number];
export type BridgeStatus = "busy" | "idle";
const COORD_TYPES = ["INTENT", "CLAIM", "RELEASE", "QUESTION", "FINDING", "WARNING", "CHECK_RESULT", "HANDOFF", "ACK", "SUPERSEDE"] as const;
export type CoordinationMessage = { version: 1; type: typeof COORD_TYPES[number]; replyTo?: string; expires: number };
export type CoordinationSnapshot = { version: 1; objective?: string; area?: string; planned?: string; modified?: string; running?: string; finding?: string; blocker?: string; claims?: { path: string; expires: number; revision: string }[] };

export interface BridgeRecord {
	v: 1;
	id: string;
	harness: Harness;
	name: string;
	workspace: string;
	cwd: string;
	pid: number;
	/** Field 22 of /proc/<pid>/stat where /proc exists, else "". */
	procStart: string;
	started: number;
	heartbeat: number;
	/** CLOCK_MONOTONIC ms at the last heartbeat on Linux, else 0 (empty). */
	awake: number;
	/** /proc/sys/kernel/random/boot_id on Linux, else "". */
	boot: string;
	status: BridgeStatus;
	wakes: boolean;
	shared: boolean;
	coordination?: CoordinationSnapshot;
}

export interface BridgeMessage {
	v: 1;
	id: string;
	from: { id: string; harness: Harness; name: string };
	to: string;
	workspace: string;
	cwd?: string;
	text: string;
	sent: number;
	coordination?: CoordinationMessage;
}

export const MAX_TEXT = 8000;
/** A claimed file left this long is delivered again. */
export const REDELIVER_AFTER_MS = 2 * 60_000;
/** An inbox that no record claims is removed once it is this old: its receiver is gone. */
export const ORPHAN_INBOX_MS = 60_000;
/** A shared process counts as live while its heartbeat is this recent (awake time). */
export const SHARED_LIVE_MS = 2 * 3600_000;
const INBOX_LIMIT = 128;
/** Unread messages of a session that died wait this long for the next session of its harness and workspace. */
export const UNREAD_KEEP_MS = 24 * 60 * 60_000;
const RECORD_MAX_BYTES = 16 * 1024;
const MESSAGE_MAX_BYTES = 128 * 1024;
const DELIVERED_MEMORY = 1024;
const ID = /^[a-z0-9-]{4,64}$/;
const MESSAGE_FILE = /^(\d{10,16}-[0-9a-f]{8})\.json$/;
const SESSION_FILE = /^([a-z0-9-]{4,64})\.json$/;
const hasProc = process.platform === "linux";

/** `$YUNUSBRIDGE_DIR`, else `$XDG_RUNTIME_DIR/yunusbridge`, else `<tmp>/yunusbridge-<uid>`. */
export function bridgeRoot(env: NodeJS.ProcessEnv = process.env): string {
	if (env.YUNUSBRIDGE_DIR) return path.resolve(env.YUNUSBRIDGE_DIR);
	if (env.XDG_RUNTIME_DIR) return path.join(env.XDG_RUNTIME_DIR, "yunusbridge");
	const user = typeof process.getuid === "function" ? process.getuid() : os.userInfo().username;
	return path.join(os.tmpdir(), `yunusbridge-${user}`);
}

/** A directory of the bridge must be a real one (not a link) that belongs to this user. */
function checkDirectory(dir: string): fs.Stats {
	const info = fs.lstatSync(dir);
	if (info.isSymbolicLink() || !info.isDirectory()) throw new Error(`bridge directory is not a plain directory: ${dir}`);
	if (typeof process.getuid === "function" && info.uid !== process.getuid()) throw new Error(`bridge directory belongs to another user: ${dir}`);
	return info;
}

/** The root must be a real directory of this user that nobody else can enter. */
function ensureRoot(root: string): void {
	fs.mkdirSync(root, { recursive: true, mode: 0o700 });
	const info = checkDirectory(root);
	if (process.platform !== "win32" && (info.mode & 0o077) !== 0) fs.chmodSync(root, 0o700);
}

/** Creates a folder inside the root when it is missing; one that exists must pass the same checks. */
function privateDir(dir: string): void {
	try {
		fs.mkdirSync(dir, { mode: 0o700 });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
	}
	checkDirectory(dir);
}

/** A temporary name in the same directory, then a rename: a reader never sees half a file. */
function writeAtomic(file: string, data: string): void {
	const temporary = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
	try {
		fs.writeFileSync(temporary, data, { flag: "wx", mode: 0o600 });
		renameReplacing(temporary, file);
	} catch (error) {
		try { fs.unlinkSync(temporary); } catch { /* never created */ }
		throw error;
	}
}

/** Returned by `readJson` when the read itself failed: the file may be fine, so it is kept. */
const UNREADABLE = Symbol("unreadable");
const UNVERIFIED = Symbol("sender identity unavailable");

/**
 * Small regular files of this user only: a FIFO, a link, a huge file or text that is not JSON
 * gives `undefined`; an I/O error (permissions, descriptors, a disk fault) gives `UNREADABLE`.
 */
function readJson(file: string, maxBytes: number): unknown {
	let fd: number | undefined;
	try {
		fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
		const info = fs.fstatSync(fd);
		if (!info.isFile() || info.size > maxBytes) return undefined;
		if (typeof process.getuid === "function" && info.uid !== process.getuid()) return undefined;
		const text = fs.readFileSync(fd, "utf8");
		try { return JSON.parse(text); } catch { return undefined; }
	} catch (error) {
		// A link (O_NOFOLLOW) is not a file of ours; everything else is trouble with the read.
		const code = (error as NodeJS.ErrnoException).code;
		return code === "ELOOP" || code === "EMLINK" ? undefined : UNREADABLE;
	} finally {
		if (fd !== undefined) fs.closeSync(fd);
	}
}

const isHarness = (value: unknown): value is Harness => HARNESSES.includes(value as Harness);
const isText = (value: unknown, max: number): value is string => typeof value === "string" && value.length > 0 && value.length <= max;
const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const codePoints = (text: string): number => { let n = 0; for (const _ of text) n++; return n; };
function coordinationMessage(v: any, now = Date.now()): CoordinationMessage | undefined {
	if (!v || typeof v !== "object" || Array.isArray(v) || v.version !== 1 || !COORD_TYPES.includes(v.type) ||
		!Number.isSafeInteger(v.expires) || v.expires <= now ||
		(v.replyTo !== undefined && (typeof v.replyTo !== "string" || !/^\d{10,16}-[0-9a-f]{8}$/.test(v.replyTo))) ||
		Object.keys(v).some(k => !["version", "type", "replyTo", "expires"].includes(k))) return undefined;
	return { version: 1, type: v.type, ...(v.replyTo ? {replyTo: v.replyTo} : {}), expires: v.expires };
}
function coordinationSnapshot(v: any): CoordinationSnapshot | undefined {
	if (!v || typeof v !== "object" || Array.isArray(v) || v.version !== 1) return undefined;
	const out: CoordinationSnapshot = {version: 1};
	for (const key of ["objective", "area", "planned", "modified", "running", "finding", "blocker"] as const) {
		if (typeof v[key] !== "string") continue;
		const safe = redactSecrets(v[key]).replace(/[\x00-\x1f\x7f-\x9f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 240);
		if (safe) out[key] = safe;
	}
	if (Array.isArray(v.claims)) out.claims = v.claims.slice(0, 16).filter((c: any) => c && typeof c.path === "string" && c.path.length <= 240 &&
		!path.isAbsolute(c.path) && c.path !== "." && !c.path.split(/[\\/]/).some((p: string) => !p || p === "." || p === "..") &&
		!/[\x00-\x1f\x7f-\x9f]/.test(c.path) && redactSecrets(c.path) === c.path && Number.isSafeInteger(c.expires) && c.expires > Date.now() &&
		typeof c.revision === "string" && /^[a-f0-9]{7,64}$/.test(c.revision)).map((c: any) => ({path: c.path, expires: c.expires, revision: c.revision}));
	return out;
}

function parseRecord(value: any, expectedId?: string): BridgeRecord | undefined {
	if (!value || value.v !== 1 || typeof value.id !== "string" || !ID.test(value.id) || (expectedId && value.id !== expectedId)) return undefined;
	if (!isHarness(value.harness) || !isText(value.name, 80) || !isText(value.workspace, 4096) || !isText(value.cwd, 4096)) return undefined;
	if (!Number.isInteger(value.pid) || value.pid <= 0 || !finite(value.started) || !finite(value.heartbeat)) return undefined;
	if (value.status !== "busy" && value.status !== "idle") return undefined;
	if (typeof value.wakes !== "boolean" || typeof value.shared !== "boolean") return undefined;
	const coordination = coordinationSnapshot(value.coordination);
	return {
		v: 1, id: value.id, harness: value.harness, name: value.name, workspace: value.workspace, cwd: value.cwd, pid: value.pid,
		procStart: typeof value.procStart === "string" ? value.procStart : "", started: value.started, heartbeat: value.heartbeat,
		awake: finite(value.awake) && value.awake > 0 ? value.awake : 0, boot: typeof value.boot === "string" ? value.boot : "",
		status: value.status, wakes: value.wakes, shared: value.shared,
		...(coordination ? {coordination} : {}),
	};
}

function parseMessage(value: any, expectedId: string, self: { id: string; harness: Harness; workspace: string; cwd: string }, root: string): BridgeMessage | typeof UNVERIFIED | undefined {
	if (!value || value.v !== 1 || value.id !== expectedId || value.to !== self.id) return undefined;
	const from = value.from;
	if (!from || typeof from.id !== "string" || !ID.test(from.id) || !isHarness(from.harness) || !isText(from.name, 80)) return undefined;
	const coordination = value.coordination === undefined ? undefined : coordinationMessage(value.coordination);
	if (value.coordination !== undefined && !coordination) return undefined;
	if (value.workspace !== self.workspace && !isOgpi(self) && !isOgpi(from)) return undefined;
	if (value.workspace !== self.workspace || isOgpi(self) || from.harness === "ogpi" || (from.harness === "yunuspi" && from.id.startsWith("ogpi-"))) {
		const peer = readSessions(root).find(({record}) => record.id === from.id)?.record;
		if (!peer || (!isOgpi(peer) && !isOgpi(self)) || !isLive(peer) || peer.name !== from.name || peer.harness !== from.harness ||
			peer.workspace !== value.workspace || peer.cwd !== value.cwd || !relatedWorkspace(self, peer)) return UNVERIFIED;
	}
	if (typeof value.text !== "string" || !finite(value.sent)) return undefined;
	const length = codePoints(value.text);
	if (length < 1 || length > MAX_TEXT) return undefined;
	return { v: 1, id: value.id, from: { id: from.id, harness: from.harness, name: from.name }, to: value.to, workspace: value.workspace, ...(typeof value.cwd === "string" ? { cwd: value.cwd } : {}), text: value.text, sent: value.sent, ...(coordination ? {coordination} : {}) };
}

/** Field 22 of /proc/<pid>/stat, parsed after the LAST ")" because the command name may hold one. */
export function procStartOf(pid: number): string {
	if (!hasProc) return "";
	try {
		const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
		return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] ?? "";
	} catch {
		return "";
	}
}

let cachedBoot: string | undefined;
/** The boot id on Linux; "" elsewhere. */
export function bootId(): string {
	if (cachedBoot === undefined) {
		try { cachedBoot = hasProc ? fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim() : ""; } catch { cachedBoot = ""; }
	}
	return cachedBoot;
}

/** Awake time: CLOCK_MONOTONIC in ms, which does not advance while the machine is suspended. */
export function awakeNow(): { awake: number; boot: string } {
	const boot = bootId();
	return boot ? { awake: Number(process.hrtime.bigint() / 1000000n), boot } : { awake: 0, boot: "" };
}

/** A same-boot monotonic clock excludes suspend; other platforms use wall time. */
export function heartbeatIsRecent(record: Pick<BridgeRecord, "boot" | "awake" | "heartbeat">, now: number, here: { awake: number; boot: string }): boolean {
	if (here.boot && record.boot === here.boot && record.awake > 0) return here.awake - record.awake <= SHARED_LIVE_MS;
	return now - record.heartbeat <= SHARED_LIVE_MS;
}

function pidExists(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		// EPERM: the process exists but is not ours. Where /proc exists the start time rules it out.
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/** The process exists and, where /proc exists, is still the one that wrote the record. */
const processRuns = (record: BridgeRecord): boolean =>
	pidExists(record.pid) && !(hasProc && record.procStart && procStartOf(record.pid) !== record.procStart);

/** Its process runs; one of several conversations in a shared process was also heard from lately. */
export function isLive(record: BridgeRecord, now = Date.now()): boolean {
	if (!processRuns(record)) return false;
	if (!record.shared) return true;
	// A shared process outlives the conversation, so its record also needs a recent heartbeat.
	return heartbeatIsRecent(record, now, awakeNow());
}

export interface SessionEntry { record: BridgeRecord; file: string }

const isOgpi = (record: Pick<BridgeRecord, "id" | "harness">): boolean =>
	record.harness === "ogpi" || (record.harness === "yunuspi" && record.id.startsWith("ogpi-"));

// A checkout is the nearest .git marker, not the common Git directory: a
// linked or nested worktree is a separate authority boundary.
function physicalWorkspace(cwd: string): { cwd: string; git?: string } | undefined {
	if (!path.isAbsolute(cwd)) return undefined;
	let real: string;
	try { real = fs.realpathSync(cwd); if (!fs.statSync(real).isDirectory()) return undefined; } catch { return undefined; }
	let dir = real;
	for (;;) {
		try {
			const marker = path.join(dir, ".git"), info = fs.lstatSync(marker);
			if (info.isDirectory()) { try { if (!fs.lstatSync(path.join(marker, "HEAD")).isFile()) return undefined; } catch { return undefined; } }
			else if (!info.isFile() || info.size > 4096 || !fs.readFileSync(marker, "utf8").startsWith("gitdir: ")) return undefined;
			return { cwd: real, git: dir };
		}
		catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") return undefined; }
		const parent = path.dirname(dir); if (parent === dir) return { cwd: real }; dir = parent;
	}
}
function relatedWorkspace(a: { workspace: string; cwd?: string }, b: { workspace: string; cwd?: string }): boolean {
	const left = physicalWorkspace(a.cwd ?? a.workspace), right = physicalWorkspace(b.cwd ?? b.workspace);
	if (!left || !right) return false;
	if (left.git || right.git) return !!left.git && left.git === right.git;
	if (left.cwd === right.cwd) return true;
	const catchalls = new Set([path.parse(left.cwd).root, path.resolve(os.homedir()), path.resolve(os.tmpdir()), "/var/tmp"]);
	if (catchalls.has(left.cwd) || catchalls.has(right.cwd)) return false;
	const within = (parent: string, child: string): boolean => {
		const rel = path.relative(parent, child);
		return !!rel && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
	};
	return within(left.cwd, right.cwd) || within(right.cwd, left.cwd);
}

/** Every well-formed record in `sessions/`, live or not. */
export function readSessions(root: string): SessionEntry[] {
	const directory = path.join(root, "sessions");
	let names: string[];
	try { names = fs.readdirSync(directory); } catch { return []; }
	const entries: SessionEntry[] = [];
	for (const name of names) {
		const match = SESSION_FILE.exec(name);
		if (!match) continue;
		const file = path.join(directory, name);
		const record = parseRecord(readJson(file, RECORD_MAX_BYTES), match[1]);
		if (record) entries.push({ record, file });
	}
	return entries;
}

const removeInbox = (root: string, id: string): void => fs.rmSync(path.join(root, "inbox", id), { recursive: true, force: true });

/** The unread message files of a session, claimed ones included, oldest first. */
function unread(root: string, id: string): string[] {
	const inbox = path.join(root, "inbox", id);
	try { checkDirectory(inbox); } catch { return []; }
	return [inbox, path.join(inbox, ".taken")]
		.flatMap((directory) => safeList(directory).filter((name) => MESSAGE_FILE.test(name)).map((name) => path.join(directory, name)))
		.sort((a, b) => path.basename(a).localeCompare(path.basename(b)));
}

/**
 * Moves the unread messages of ended sessions of the same harness and workspace into the inbox of
 * `heir`, readdressed to it (docs/BRIDGE.md of yunusclaude, "Unread messages of a session that died").
 * OGPI signs as `yunuspi` too, so the id prefix must match as well. A quiet conversation whose process still runs reads its own mail.
 */
function inherit(root: string, heir: { id: string; harness: string; workspace: string }, now: number): void {
	const target = path.join(root, "inbox", heir.id);
	const kind = (id: string): string => id.slice(0, id.indexOf("-") + 1);
	for (const { record } of readSessions(root)) {
		if (record.id === heir.id || record.harness !== heir.harness || record.workspace !== heir.workspace || kind(record.id) !== kind(heir.id) || processRuns(record)) continue;
		for (const file of unread(root, record.id)) {
			if (safeList(target).filter((name) => MESSAGE_FILE.test(name)).length >= INBOX_LIMIT) return;
			// Claimed first, under a name no reader takes: of two sessions that start together one hands it on.
			const held = path.join(target, `.${path.basename(file)}.moving`);
			try {
				if (now - fs.lstatSync(file).mtimeMs > UNREAD_KEEP_MS) continue;
				fs.renameSync(file, held);
			} catch { continue; }
			try {
				const message = JSON.parse(fs.readFileSync(held, "utf8")) as Record<string, unknown>;
				writeAtomic(path.join(target, path.basename(file)), JSON.stringify({ ...message, to: heir.id }));
				fs.unlinkSync(held);
			} catch {
				try { fs.renameSync(held, file); } catch { /* the dead session's inbox is gone */ }
			}
		}
	}
}

/**
 * Deletes the record and inbox of every session that is not live (kept for a day while unread
 * messages wait in it for the next session of that harness), stale temporary files, and
 * inboxes that no record claims (after a grace period: a starting session makes its inbox
 * first and writes its record right after).
 */
export function sweep(root: string, now = Date.now()): void {
	const known = new Set<string>();
	for (const { record, file } of readSessions(root)) {
		if (isLive(record, now)) { known.add(record.id); continue; }
		if (now - record.heartbeat < UNREAD_KEEP_MS && unread(root, record.id).length) { known.add(record.id); continue; }
		try { fs.unlinkSync(file); } catch { /* another participant swept it */ }
		try { removeInbox(root, record.id); } catch { /* removed under us */ }
	}
	const stale = (file: string, ageMs: number): boolean => {
		try { return now - fs.lstatSync(file).mtimeMs > ageMs; } catch { return false; }
	};
	for (const name of safeList(path.join(root, "sessions"))) {
		const file = path.join(root, "sessions", name);
		if (name.endsWith(".tmp") && stale(file, 10 * 60_000)) try { fs.unlinkSync(file); } catch { /* gone */ }
	}
	for (const name of safeList(path.join(root, "inbox"))) {
		if (known.has(name)) continue;
		const directory = path.join(root, "inbox", name);
		if (stale(directory, ORPHAN_INBOX_MS)) try { fs.rmSync(directory, { recursive: true, force: true }); } catch { /* gone */ }
	}
}

function safeList(directory: string): string[] {
	try { return fs.readdirSync(directory); } catch { return []; }
}

/** Live sessions of this workspace other than `self`, by name. */
export function listPeers(root: string, self: { id: string; harness?: Harness; workspace: string; cwd?: string }, now = Date.now()): BridgeRecord[] {
	return readSessions(root)
		.map(({ record }) => record)
		.filter((record) => record.id !== self.id && isLive(record, now) &&
			(isOgpi(record) || (self.harness && isOgpi({id: self.id, harness: self.harness})) ? relatedWorkspace(self, record) : record.workspace === self.workspace))
		.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

export interface Received {
	message: BridgeMessage;
	/** Delivered: delete the claimed file and remember the id so it is never handed over twice. */
	done(): void;
	/** Not delivered: the claimed file stays and is offered again after two minutes. */
	abandon(): void;
}

export type SendResult = { ok: true; id: string; to: BridgeRecord } | { ok: false; error: string };

/**
 * The id of a session for the protocol: the harness prefix, the first 8 letters or digits of the
 * harness's own session id and the process id in base 36. Two processes that open the same saved
 * session at once get different ids, so neither deletes the other's record or inbox.
 */
export function bridgeId(prefix: string, sessionId: string, pid = process.pid): string {
	const stem = sessionId.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 8);
	return `${prefix}-${stem}-${pid.toString(36)}`;
}

export interface OpenOptions {
	harness: Harness;
	id: string;
	name: string;
	cwd: string;
	/** The git top level of the folder, else its real path. */
	workspace: string;
	wakes: boolean;
	shared?: boolean;
	pid?: number;
	root?: string;
}

export interface BridgeSession {
	readonly id: string;
	readonly name: string;
	readonly workspace: string;
	readonly root: string;
	/** The inbox directory, for a file watcher. */
	readonly inbox: string;
	setStatus(status: BridgeStatus): void;
	setCoordination(snapshot?: CoordinationSnapshot): void;
	/** Refreshes the record (heartbeat, awake clock) and sweeps dead sessions. */
	heartbeat(): void;
	peers(): BridgeRecord[];
	send(to: string, text: string, coordination?: CoordinationMessage): SendResult;
	/** New messages (claimed now) and claimed ones left unfinished; `startup` offers all of the latter. */
	receive(options?: { startup?: boolean }): Received[];
	/** Deletes this session's record and inbox. */
	close(): void;
}

export function openSession(options: OpenOptions): BridgeSession {
	const root = options.root ?? bridgeRoot();
	if (!ID.test(options.id)) throw new Error(`invalid bridge session id: ${options.id}`);
	ensureRoot(root);
	privateDir(path.join(root, "sessions"));
	privateDir(path.join(root, "inbox"));
	const pid = options.pid ?? process.pid;
	const recordFile = path.join(root, "sessions", `${options.id}.json`);
	const inbox = path.join(root, "inbox", options.id);
	const taken = path.join(inbox, ".taken");
	const self = { id: options.id, harness: options.harness, workspace: options.workspace, cwd: options.cwd };
	const delivered = new Set<string>();
	const inflight = new Set<string>();
	const started = Date.now();
	let status: BridgeStatus = "idle";
	let snapshot: CoordinationSnapshot | undefined;

	const write = (now = Date.now()): void => {
		const clock = awakeNow();
		const record: BridgeRecord = {
			v: 1, id: options.id, harness: options.harness, name: options.name, workspace: options.workspace, cwd: options.cwd, pid,
			procStart: procStartOf(pid), started, heartbeat: now, awake: clock.awake, boot: clock.boot, status,
			wakes: options.wakes, shared: options.shared ?? false,
			...(snapshot ? {coordination: snapshot} : {}),
		};
		writeAtomic(recordFile, JSON.stringify(record));
	};
	// The receiver makes its own inbox before it is visible: a sender never creates one, so a
	// missing inbox means the peer is gone.
	privateDir(inbox);
	privateDir(taken);
	write();
	inherit(root, { ...self, harness: options.harness }, started);
	sweep(root);

	const remember = (id: string): void => {
		delivered.add(id);
		if (delivered.size > DELIVERED_MEMORY) delivered.delete(delivered.values().next().value!);
	};
	const offer = (file: string, name: string): Received | undefined => {
		const id = MESSAGE_FILE.exec(name)![1]!;
		if (inflight.has(id)) return undefined;
		if (delivered.has(id)) { try { fs.unlinkSync(file); } catch { /* gone */ } return undefined; }
		const content = readJson(file, MESSAGE_MAX_BYTES);
		// The read failed, not the message: it stays claimed and is offered again later.
		if (content === UNREADABLE) return undefined;
		const message = parseMessage(content, id, self, root);
		if (message === UNVERIFIED) return undefined; // Retain until identity can be proven or explicitly recovered.
		if (!message) { try { fs.unlinkSync(file); } catch { /* gone */ } return undefined; }
		inflight.add(id);
		return {
			message,
			done: () => { inflight.delete(id); remember(id); try { fs.unlinkSync(file); } catch { /* gone */ } },
			abandon: () => { inflight.delete(id); },
		};
	};
	const messageFiles = (directory: string): string[] => safeList(directory).filter((name) => MESSAGE_FILE.test(name)).sort();

	return {
		id: options.id, name: options.name, workspace: options.workspace, root, inbox,
		setStatus(next) {
			if (next === status) return;
			status = next;
			write();
		},
		setCoordination(next) { snapshot = next ? coordinationSnapshot(next) : undefined; write(); },
		heartbeat() {
			write();
			sweep(root);
		},
		peers: () => listPeers(root, self),
		send(to, text, coordination) {
			if (typeof text !== "string") return { ok: false, error: "The message must be text." };
			const length = codePoints(text);
			if (coordination && !coordinationMessage(coordination)) return {ok: false, error: "Invalid or expired coordination metadata."};
			if (length < 1 || length > MAX_TEXT) return { ok: false, error: `The message must be 1 to ${MAX_TEXT} characters; this one has ${length}.` };
			const matches = listPeers(root, self).filter((peer) => peer.id === to || peer.name === to);
			if (matches.length === 0) return { ok: false, error: `No live session called ${JSON.stringify(to)} in this workspace.` };
			if (matches.length > 1) return { ok: false, error: `${JSON.stringify(to)} names ${matches.length} sessions; use one of their ids: ${matches.map((peer) => peer.id).join(", ")}.` };
			const peer = matches[0]!;
			const directory = path.join(root, "inbox", peer.id);
			try { checkDirectory(directory); } catch { return { ok: false, error: `${peer.name} has no inbox to receive it; the session has probably just ended.` }; }
			if (messageFiles(directory).length >= INBOX_LIMIT) return { ok: false, error: `The inbox of ${peer.name} is full (${INBOX_LIMIT} messages).` };
			const sent = Date.now();
			const id = `${sent}-${randomBytes(4).toString("hex")}`;
			const latest = readSessions(root).find(({record}) => record.id === peer.id)?.record;
			if (!latest || latest.pid !== peer.pid || latest.procStart !== peer.procStart || latest.name !== peer.name || latest.harness !== peer.harness ||
				!isLive(latest) || (isOgpi(latest) || isOgpi(self) ? !relatedWorkspace(self, latest) : latest.workspace !== self.workspace))
				return { ok: false, error: "The peer changed or is no longer available." };
			const extra = coordination ? coordinationMessage(coordination) : undefined;
			if (coordination && !extra) return {ok: false, error: "Coordination metadata expired before send."};
			const message: BridgeMessage = { v: 1, id, from: { id: options.id, harness: options.harness, name: options.name }, to: peer.id, workspace: options.workspace, ...(isOgpi(peer) || isOgpi(self) ? { cwd: options.cwd } : {}), text, sent, ...(extra ? {coordination: extra} : {}) };
			writeAtomic(path.join(directory, `${id}.json`), JSON.stringify(message));
			return { ok: true, id, to: peer };
		},
		receive({ startup = false } = {}) {
			const out: Received[] = [];
			const now = Date.now();
			privateDir(inbox);
			privateDir(taken);
			// Left-over claims first: the ones claimed below must not be offered twice.
			for (const name of messageFiles(taken)) {
				const file = path.join(taken, name);
				let age = Infinity;
				try { age = now - fs.lstatSync(file).mtimeMs; } catch { continue; }
				if (!startup && age <= REDELIVER_AFTER_MS) continue;
				const item = offer(file, name);
				if (item) out.push(item);
			}
			for (const name of messageFiles(inbox)) {
				const file = path.join(taken, name);
				try { fs.renameSync(path.join(inbox, name), file); } catch { continue; }
				// A rename keeps the old modification time; the claim time starts the two minutes.
				try { fs.utimesSync(file, now / 1000, now / 1000); } catch { /* the claim still holds */ }
				const item = offer(file, name);
				if (item) out.push(item);
			}
			return out;
		},
		close() {
			try { fs.unlinkSync(recordFile); } catch { /* already gone */ }
			try { removeInbox(root, options.id); } catch { /* already gone */ }
		},
	};
}
