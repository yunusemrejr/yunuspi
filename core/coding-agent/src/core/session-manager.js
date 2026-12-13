import { uuidv7 } from "@yunuspi/ai/utils/uuid";
import { randomUUID } from "crypto";
import { closeSync, constants, createReadStream, existsSync, fstatSync, fsyncSync, ftruncateSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, realpathSync, rmSync, statSync, unlinkSync, watch, writeFileSync, writeSync, } from "fs";
import { lstat, open, readdir } from "fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "path";
import { StringDecoder } from "string_decoder";
import { APP_NAME, getAgentDir as getDefaultAgentDir, getSessionsDir } from "../config.js";
import { normalizePath, resolvePath } from "../utils/paths.js";
import { withSessionWriteLock } from "../utils/session-write-lock.js";
import { renameReplacing, syncDirectory } from "../utils/platform-fs.js";
import { createBranchSummaryMessage, createCompactionSummaryMessage, createCustomMessage, } from "./messages.js";
export const CURRENT_SESSION_VERSION = 3;
function createSessionId() {
    return uuidv7();
}
export function assertValidSessionId(id) {
    if (!/^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(id)) {
        throw new Error("Session id must be non-empty, contain only alphanumeric characters, '-', '_', and '.', and start and end with an alphanumeric character");
    }
}
/** Generate a unique short ID (8 hex chars, collision-checked) */
function generateId(byId) {
    for (let i = 0; i < 100; i++) {
        const id = randomUUID().slice(0, 8);
        if (!byId.has(id))
            return id;
    }
    // Fallback to full UUID if somehow we have collisions
    return randomUUID();
}
/** Migrate v1 → v2: add id/parentId tree structure. Mutates in place. */
function migrateV1ToV2(entries) {
    const ids = new Set();
    let prevId = null;
    for (const entry of entries) {
        if (entry.type === "session") {
            entry.version = 2;
            continue;
        }
        entry.id = generateId(ids);
        ids.add(entry.id);
        entry.parentId = prevId;
        prevId = entry.id;
        // Convert firstKeptEntryIndex to firstKeptEntryId for compaction
        if (entry.type === "compaction") {
            const comp = entry;
            if (typeof comp.firstKeptEntryIndex === "number") {
                const targetEntry = entries[comp.firstKeptEntryIndex];
                if (targetEntry && targetEntry.type !== "session") {
                    comp.firstKeptEntryId = targetEntry.id;
                }
                delete comp.firstKeptEntryIndex;
            }
        }
    }
}
/** Migrate v2 → v3: rename hookMessage role to custom. Mutates in place. */
function migrateV2ToV3(entries) {
    for (const entry of entries) {
        if (entry.type === "session") {
            entry.version = 3;
            continue;
        }
        // Update message entries with hookMessage role
        if (entry.type === "message") {
            const msgEntry = entry;
            if (msgEntry.message && msgEntry.message.role === "hookMessage") {
                msgEntry.message.role = "custom";
            }
        }
    }
}
/**
 * Run all necessary migrations to bring entries to current version.
 * Mutates entries in place. Returns true if any migration was applied.
 */
function migrateToCurrentVersion(entries) {
    const header = entries.find((e) => e.type === "session");
    const version = header?.version ?? 1;
    if (version >= CURRENT_SESSION_VERSION)
        return false;
    if (version < 2)
        migrateV1ToV2(entries);
    if (version < 3)
        migrateV2ToV3(entries);
    return true;
}
/** Exported for testing */
export function migrateSessionEntries(entries) {
    migrateToCurrentVersion(entries);
}
/** Exported for compaction.test.ts */
export function parseSessionEntries(content) {
    const entries = [];
    const lines = content.trim().split("\n");
    for (const line of lines) {
        if (!line.trim())
            continue;
        try {
            const entry = JSON.parse(line);
            entries.push(entry);
        }
        catch {
            // Skip malformed lines
        }
    }
    return entries;
}
export function getLatestCompactionEntry(entries) {
    for (let i = entries.length - 1; i >= 0; i--) {
        if (entries[i].type === "compaction") {
            return entries[i];
        }
    }
    return null;
}
function buildEntryIndex(entries, byId) {
    if (byId)
        return byId;
    const index = new Map();
    for (const entry of entries) {
        index.set(entry.id, entry);
    }
    return index;
}
const accountingReceiptTypes = new Set(["auxiliary-model-usage-v1", "subagent-cost-v1", "subagent-lifecycle-v1"]);
const MAX_ACCOUNTING_REPLAY_BYTES = 128 * 1024 * 1024;
const MAX_ACCOUNTING_REPLAY_RECORDS = 200_000;
// Open views can share a transcript with a retired runtime that still owns a
// billable request. Observe only the exact file generation and session ID.
const accountingViews = new Map();
function accountingViewKey(file, sessionId, identity) {
    return `${file}\0${sessionId}\0${identity.dev}:${identity.ino}`;
}
function stopAccountingWatch(view) {
    view.watcher?.close();
    view.watcher = undefined;
    clearTimeout(view.timer);
    view.timer = undefined;
    view.dirty = false;
}
function releaseAccountingView(view) {
    stopAccountingWatch(view);
    const { key, ref } = view;
    const views = accountingViews.get(key);
    if (!views) return;
    views.delete(ref);
    if (!views.size) accountingViews.delete(key);
}
const accountingViewFinalizer = new FinalizationRegistry(releaseAccountingView);
const originalSessionPendingReceipts = new Set([
    "jev", "span", "project-memory", "project-memory-rerank", "web_search", "source_check", "fetch_content", "web_research",
    "audio_generate", "narration_tts", "image-understand", "image-generate",
]);
function isRecoveredChildCost(entry) {
    return entry.type === "custom" && entry.customType === "subagent-cost-v1" && typeof entry.data?.recoveredForSessionId === "string";
}
export function isAccountingOnlySessionEntry(entry) {
    return isRecoveredChildCost(entry) || entry.type === "custom" && entry.accountingOnly === true &&
        accountingReceiptTypes.has(entry.customType);
}

class AccountingOwnerChanged extends Error {}
function matchesAccountingOwner(stat, expected) {
    return stat?.isFile() && stat.dev === expected.dev && stat.ino === expected.ino;
}
function buildSessionPath(entries, leafId, byId) {
    const index = buildEntryIndex(entries, byId);
    let leaf;
    if (leafId === null) {
        return [];
    }
    if (leafId) {
        leaf = index.get(leafId);
    }
    leaf ??= entries.findLast(entry => !isAccountingOnlySessionEntry(entry));
    return walkSessionPath(index, leaf);
}
function walkSessionPath(index, leaf) {
    const path = [];
    let current = leaf;
    while (current) {
        if (path.length > index.size) {
            throw new Error("Cannot read session branch: cyclic parent links");
        }
        path.push(current);
        current = current.parentId ? index.get(current.parentId) : undefined;
    }
    path.reverse();
    return path;
}
function getSessionContextSettings(path) {
    let thinkingLevel = "off";
    let model = null;
    for (const entry of path) {
        if (entry.type === "thinking_level_change") {
            thinkingLevel = entry.thinkingLevel;
        }
        else if (entry.type === "model_change") {
            model = { provider: entry.provider, modelId: entry.modelId };
        }
        else if (entry.type === "message" && entry.message.role === "assistant") {
            model = { provider: entry.message.provider, modelId: entry.message.model };
        }
    }
    return { thinkingLevel, model };
}
/**
 * Project one selected session entry into LLM/runtime messages.
 * Plain custom entries are display/state entries and do not participate in context.
 */
export function sessionEntryToContextMessages(entry) {
    if (entry.type === "message") {
        const message = entry.message;
        // Session files are parsed without validation; old versions, forks, or
        // hand-edited files can contain messages with null/missing content.
        if ((message.role === "user" || message.role === "assistant" || message.role === "toolResult") &&
            message.content == null) {
            return [{ ...message, content: [] }];
        }
        return [message];
    }
    if (entry.type === "custom_message") {
        if (entry.excludeFromContext === true) {
            return [];
        }
        return [
            createCustomMessage(entry.customType, entry.content ?? [], entry.display, entry.details, entry.timestamp, entry.excludeFromContext),
        ];
    }
    if (entry.type === "branch_summary" && entry.summary) {
        return [createBranchSummaryMessage(entry.summary, entry.fromId, entry.timestamp)];
    }
    if (entry.type === "compaction") {
        return [createCompactionSummaryMessage(entry.summary, entry.tokensBefore, entry.timestamp)];
    }
    return [];
}
/**
 * Build the active, compaction-aware session entry list.
 *
 * This follows the current leaf path. If the path contains compaction entries,
 * the latest compaction is represented by the compaction entry itself, followed
 * by the kept entries starting at firstKeptEntryId and all entries after the
 * compaction entry. Older summarized entries are omitted.
 */
export function buildContextEntries(entries, leafId, byId) {
    return contextEntriesFromPath(buildSessionPath(entries, leafId, byId));
}
function contextEntriesFromPath(path) {
    const compactionIdx = path.findLastIndex(entry => entry.type === "compaction");
    if (compactionIdx < 0) {
        return path;
    }
    const compaction = path[compactionIdx];
    const contextEntries = [compaction];
    let foundFirstKept = false;
    for (let i = 0; i < compactionIdx; i++) {
        const entry = path[i];
        if (entry.id === compaction.firstKeptEntryId) {
            foundFirstKept = true;
        }
        if (foundFirstKept) {
            contextEntries.push(entry);
        }
    }
    contextEntries.push(...path.slice(compactionIdx + 1));
    return contextEntries;
}
/**
 * Build the session context from entries using tree traversal.
 * If leafId is provided, walks from that entry to root.
 * Handles compaction and branch summaries along the path.
 */
export function buildSessionContext(entries, leafId, byId) {
    return sessionContextFromPath(buildSessionPath(entries, leafId, byId));
}
function sessionContextFromPath(path) {
    const { thinkingLevel, model } = getSessionContextSettings(path);
    const contextEntries = contextEntriesFromPath(path);
    // A start marker belongs to the assistant message it follows: providers may reuse call ids across turns.
    const saved = [];
    const startedFor = new Map();
    let owner = null;
    for (const entry of contextEntries) {
        if (entry.type === "custom" && entry.customType === "tool-start-v1") {
            if (owner && typeof entry.data?.toolCallId === "string") startedFor.get(owner).add(entry.data.toolCallId);
            continue;
        }
        for (const message of sessionEntryToContextMessages(entry)) {
            saved.push(message);
            if (message.role === "assistant") startedFor.set(owner = message, new Set());
            else if (message.role === "user") owner = null;
        }
    }
    const messages = [];
    for (let i = 0; i < saved.length; i++) {
        const message = saved[i];
        if (message.role === "user" && Object.hasOwn(message, "desktopInputId")) {
            const { desktopInputId, ...content } = message;
            messages.push(content);
        } else {
            messages.push(message);
        }
        if (message.role !== "assistant" || message.stopReason === "aborted" || message.stopReason === "error" || !Array.isArray(message.content)) continue;
        const calls = new Map();
        for (const call of message.content) {
            if (call?.type === "toolCall" && typeof call.id === "string" && call.id && typeof call.name === "string" && call.name && !calls.has(call.id)) calls.set(call.id, call);
        }
        if (!calls.size) continue;
        const results = new Map();
        const unrelated = [];
        while (saved[i + 1] && saved[i + 1].role !== "assistant" && saved[i + 1].role !== "user") {
            const result = saved[++i];
            if (result.role !== "toolResult" || !calls.has(result.toolCallId)) unrelated.push(result);
            else if (!results.has(result.toolCallId)) results.set(result.toolCallId, result);
        }
        const started = startedFor.get(message) ?? new Set();
        const batchStarted = [...calls.keys()].some(id => started.has(id));
        // Repair each batch at its original position without rewriting the transcript.
        for (const call of calls.values()) {
            const text = started.has(call.id)
                ? "This call started and the session stopped before its result was saved. It may have taken effect. Check the real state (the file, the process, the remote side) before you run it again."
                : batchStarted
                    ? "The session stopped before this call started. Nothing was run. Call it again if it is still needed."
                    : "Interrupted before a tool result was saved. The outcome is unknown; check before retrying.";
            messages.push(results.get(call.id) ?? { role: "toolResult", toolCallId: call.id, toolName: call.name, isError: true,
                content: [{ type: "text", text }],
                timestamp: Number.isFinite(message.timestamp) ? message.timestamp : 0 });
        }
        messages.push(...unrelated);
    }
    return { messages, thinkingLevel, model };
}
/**
 * Compute the default session directory for a cwd.
 * Encodes cwd into a safe directory name under ~/.pi/agent/sessions/.
 */
function getDefaultSessionDirPath(cwd, agentDir = getDefaultAgentDir()) {
    const resolvedCwd = resolvePath(cwd);
    const resolvedAgentDir = resolvePath(agentDir);
    const safePath = `--${resolvedCwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
    return join(resolvedAgentDir, "sessions", safePath);
}
export function getDefaultSessionDir(cwd, agentDir = getDefaultAgentDir()) {
    const sessionDir = getDefaultSessionDirPath(cwd, agentDir);
    if (!existsSync(sessionDir)) {
        mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
    }
    return sessionDir;
}
const SESSION_READ_BUFFER_SIZE = 1024 * 1024;
const SESSION_HEADER_READ_BUFFER_SIZE = 4096;
/** Bound synchronous header discovery while allowing large cwd and custom metadata fields. */
const MAX_SESSION_HEADER_SCAN_BYTES = 1024 * 1024;
class SessionHeaderScanLimitError extends Error {
    constructor(filePath) {
        super(`Session header exceeds ${MAX_SESSION_HEADER_SCAN_BYTES}-byte scan limit: ${filePath}`);
        this.name = "SessionHeaderScanLimitError";
    }
}
function parseSessionEntryLine(line, onInvalidRecord) {
    if (!line.trim())
        return null;
    let entry;
    try { entry = JSON.parse(line); }
    catch {
        onInvalidRecord?.();
        return null;
    }
    if (onInvalidRecord && (typeof entry?.type !== "string" || (entry.type === "message" && typeof entry.message?.role !== "string"))) {
        onInvalidRecord();
        return null;
    }
    return entry;
}
class SessionReadBoundsError extends Error {
    constructor(code, message) {
        super(message);
        this.code = code;
    }
}
function sessionReadChanged() {
    return new SessionReadBoundsError("SESSION_READ_CHANGED", "The transcript changed while opening or reading it.");
}
function sameSessionReadStat(current, expected) {
    return matchesAccountingOwner(current, expected) && current.size === expected.size &&
        current.mtimeNs === expected.mtimeNs && current.ctimeNs === expected.ctimeNs;
}
function verifySessionReadStat(current, expected) {
    if (!sameSessionReadStat(current, expected)) throw sessionReadChanged();
}

function createSessionLineReader(acceptLine) {
    const decoder = new StringDecoder("utf8");
    const parts = [];
    return {
        append(bytes) {
            const chunk = decoder.write(bytes);
            let from = 0;
            for (let newline = chunk.indexOf("\n"); newline !== -1; newline = chunk.indexOf("\n", from)) {
                const line = chunk.slice(from, newline);
                if (parts.length) parts.push(line);
                acceptLine(parts.length ? parts.join("") : line);
                parts.length = 0;
                from = newline + 1;
            }
            if (from < chunk.length) parts.push(chunk.slice(from));
        },
        finish() {
            parts.push(decoder.end());
            return parts.join("");
        },
    };
}

/** The file's lines, split on LF only like every other reader: U+2028 is valid inside a record. */
// Discovery must not wait for a pipe writer if a file changes between lstat and open.
const discoveryFlags = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0);
async function* readSessionLines(filePath, headerOnly) {
    const lines = [];
    const reader = createSessionLineReader(line => lines.push(line));
    // Allow legacy metadata larger than the synchronous 1 MiB scan while
    // bounding an unterminated line. Probe one extra byte to distinguish EOF.
    const limit = 4 * MAX_SESSION_HEADER_SCAN_BYTES;
    const options = headerOnly ? { highWaterMark: SESSION_HEADER_READ_BUFFER_SIZE, end: limit } : {};
    let bytes = 0;
    for await (const chunk of createReadStream(filePath, { flags: discoveryFlags, ...options })) {
        bytes += chunk.length;
        if (headerOnly && bytes > limit) return;
        reader.append(chunk);
        yield* lines.splice(0);
    }
    yield reader.finish();
}

/** Write a whole session file beside its path, then rename it there: a crash or a
 * full disk leaves the old content. Returns the stat of the new file. */
function replaceSessionFile(filePath, entries) {
    const temporary = `${filePath}.rewrite-${randomUUID()}`;
    try {
        const fd = openSync(temporary, "wx", 0o600);
        let written;
        try {
            for (const entry of entries) writeFileSync(fd, `${JSON.stringify(entry)}\n`);
            fsyncSync(fd);
            written = fstatSync(fd, { bigint: true });
        }
        finally { closeSync(fd); }
        renameReplacing(temporary, filePath);
        syncDirectory(dirname(filePath));
        return written;
    }
    catch (error) {
        rmSync(temporary, { force: true });
        throw error;
    }
}

/** Cut a failed append off again. Windows gives an append handle no right to
 * truncate, so a second handle on the same file does it there. */
function cutAppend(fd, filePath, before) {
    try { ftruncateSync(fd, Number(before.size)); }
    catch (error) {
        const writable = openSync(filePath, "r+");
        try {
            if (!matchesAccountingOwner(fstatSync(writable, { bigint: true }), before)) throw error;
            ftruncateSync(writable, Number(before.size));
        }
        finally { closeSync(writable); }
    }
}

/** An unaccounted revision may replace bytes in the same inode. Recheck the
 * complete disk order off the render path instead of assuming a prefix. */
async function readAccountingLedger(filePath, sessionId, expected) {
    if (expected.size > BigInt(MAX_ACCOUNTING_REPLAY_BYTES)) {
        throw new SessionReadBoundsError("SESSION_READ_BYTE_LIMIT", "Live accounting replay exceeds its byte limit.");
    }
    const file = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
        verifySessionReadStat(await file.stat({ bigint: true }), expected);
        const end = Number(expected.size);
        const buffer = Buffer.allocUnsafe(Math.min(SESSION_READ_BUFFER_SIZE, end));
        const entries = [];
        const invalidRecord = () => { throw new SessionReadBoundsError("SESSION_READ_INVALID_RECORD", "Incomplete live accounting record."); };
        const reader = createSessionLineReader(line => {
            const entry = parseSessionEntryLine(line, invalidRecord);
            if (!entry) return;
            if (entries.length >= MAX_ACCOUNTING_REPLAY_RECORDS) {
                throw new SessionReadBoundsError("SESSION_READ_RECORD_LIMIT", "Live accounting replay exceeds its record limit.");
            }
            entries.push(entry);
        });
        for (let position = 0; position < end;) {
            const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, end - position), position);
            if (bytesRead === 0) throw sessionReadChanged();
            position += bytesRead;
            reader.append(buffer.subarray(0, bytesRead));
        }
        verifySessionReadStat(await file.stat({ bigint: true }), expected);
        verifySessionReadStat(await lstat(filePath, { bigint: true }), expected);
        // Legitimate appends and migrated transcripts end in a newline. An
        // incomplete append is never an accepted accounting boundary.
        if (reader.finish() || !entries.length) invalidRecord();
        if (entries[0].type !== "session" || entries[0].id !== sessionId) throw new AccountingOwnerChanged();
        return entries;
    }
    finally { await file.close(); }
}

/** Load entries, optionally verifying and reading a bounded immutable snapshot. */
export function loadEntriesFromFile(filePath, options) {
    const resolvedFilePath = normalizePath(filePath);
    const bounds = options?.bounds;
    if (bounds !== undefined) {
        if (!bounds || options.readOnly !== true || !Number.isSafeInteger(bounds.maxBytes) || bounds.maxBytes < 0 ||
            !Number.isSafeInteger(bounds.maxRecords) || bounds.maxRecords < 0 || typeof bounds.expected?.size !== "bigint" ||
            bounds.expected.size < 0n) {
            throw new TypeError("Bounded session reads need readOnly, bigint file stats, and nonnegative integer limits.");
        }
        if (!bounds.expected.isFile()) throw sessionReadChanged();
        if (bounds.expected.size > BigInt(bounds.maxBytes)) {
            throw new SessionReadBoundsError("SESSION_READ_BYTE_LIMIT", "The transcript exceeds the byte limit for this read.");
        }
        // Windows has neither flag; the identity checks against lstat catch a swapped or linked path there.
        if (process.platform !== "win32" && (!Number.isInteger(constants.O_NOFOLLOW) || !Number.isInteger(constants.O_NONBLOCK))) {
            throw new Error("Bounded session reads require no-follow and non-blocking file opens.");
        }
        try {
            return loadEntriesUnlocked(resolvedFilePath, false, bounds, options.onInvalidRecord);
        }
        catch (error) {
            if (["ENOENT", "ENOTDIR", "ELOOP", "ENXIO"].includes(error?.code)) throw sessionReadChanged();
            throw error;
        }
    }
    if (!existsSync(resolvedFilePath))
        return [];
    if (options?.readOnly) return loadEntriesUnlocked(resolvedFilePath, false);
    return withSessionWriteLock(resolvedFilePath, () => loadEntriesUnlocked(resolvedFilePath));
}
function quarantineSessionTail(filePath, source, start, end, buffer) {
    const out = openSync(`${filePath}.incomplete-${randomUUID()}`, 'wx', 0o600);
    try {
        for (let position = start; position < end;) {
            const count = readSync(source, buffer, 0, Math.min(buffer.length, end - position), position);
            if (!count) throw sessionReadChanged();
            for (let offset = 0; offset < count;) {
                const written = writeSync(out, buffer, offset, count - offset);
                if (!written) throw new Error('Could not save the incomplete transcript record.');
                offset += written;
            }
            position += count;
        }
        fsyncSync(out);
    } finally { closeSync(out); }
    syncDirectory(dirname(filePath));
    // Keep the original prefix intact until the exact tail bytes are durable.
    ftruncateSync(source, start);
    fsyncSync(source);
}
function loadEntriesUnlocked(resolvedFilePath, repair = true, bounds, onInvalidRecord) {
    const entries = [];
    const fd = openSync(resolvedFilePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
        const opened = fstatSync(fd, { bigint: true });
        if (bounds) verifySessionReadStat(opened, bounds.expected);
        if (!opened.isFile()) throw new Error('The transcript is not a regular file.');
        const end = bounds ? Number(bounds.expected.size) : Infinity;
        let loaded = 0, lastBoundary = 0;
        const buffer = Buffer.allocUnsafe(Math.min(SESSION_READ_BUFFER_SIZE, end));
        const acceptLine = line => {
            const entry = parseSessionEntryLine(line, onInvalidRecord);
            if (!entry) return;
            if (bounds && entries.length >= bounds.maxRecords) {
                throw new SessionReadBoundsError('SESSION_READ_RECORD_LIMIT', 'The transcript exceeds the parsed record limit for this read.');
            }
            entries.push(entry);
        };
        const reader = createSessionLineReader(acceptLine);
        while (loaded < end) {
            const bytesRead = readSync(fd, buffer, 0, Math.min(buffer.length, end - loaded), null);
            if (!bytesRead) break;
            const chunk = buffer.subarray(0, bytesRead), newline = chunk.lastIndexOf(10);
            if (newline !== -1) lastBoundary = loaded + newline + 1;
            loaded += bytesRead;
            reader.append(chunk);
        }
        const pending = reader.finish(), previousCount = entries.length;
        acceptLine(pending);
        if (bounds) {
            if (loaded !== end) throw sessionReadChanged();
            verifySessionReadStat(fstatSync(fd, { bigint: true }), bounds.expected);
            verifySessionReadStat(lstatSync(resolvedFilePath, { bigint: true }), bounds.expected);
        }
        const header = entries[0];
        if (header?.type !== 'session' || typeof header.id !== 'string') return [];
        if (header.version !== undefined) {
            if (!Number.isSafeInteger(header.version) || header.version < 1) throw new Error('Invalid session format version.');
            if (header.version > CURRENT_SESSION_VERSION) throw new Error(`This transcript uses session format ${header.version}. Update YunusPi to open it (this build supports ${CURRENT_SESSION_VERSION}).`);
        }
        if (repair && loaded > lastBoundary) {
            const writable = openSync(resolvedFilePath, constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK);
            try {
                verifySessionReadStat(fstatSync(writable, { bigint: true }), opened);
                if (entries.length > previousCount || !pending.trim()) {
                    if (!writeSync(writable, Buffer.from([10]), 0, 1, loaded)) throw new Error('Could not finish the transcript record.');
                    fsyncSync(writable);
                } else quarantineSessionTail(resolvedFilePath, writable, lastBoundary, loaded, buffer);
            } finally { closeSync(writable); }
        }
        return entries;
    }
    finally { closeSync(fd); }
}
/**
 * Inspect a physical line while searching for the first parsed session entry.
 * Blank and malformed lines are skipped to match loadEntriesFromFile().
 * Returns undefined to keep scanning, null for a parsed non-header entry, or the header.
 */
function parseSessionHeaderCandidate(line) {
    if (!line.trim())
        return undefined;
    const entry = parseSessionEntryLine(line);
    if (!entry)
        return undefined;
    if (entry.type !== "session" || typeof entry.id !== "string" || !entry.id)
        return null;
    return entry;
}
function readSessionHeaderFromFile(fd, filePath) {
    const decoder = new StringDecoder("utf8");
    const buffer = Buffer.allocUnsafe(SESSION_HEADER_READ_BUFFER_SIZE);
    const lineChunks = [];
    let scannedBytes = 0;
    while (scannedBytes < MAX_SESSION_HEADER_SCAN_BYTES) {
        const readLength = Math.min(buffer.length, MAX_SESSION_HEADER_SCAN_BYTES - scannedBytes);
        const bytesRead = readSync(fd, buffer, 0, readLength, scannedBytes);
        if (bytesRead === 0) {
            lineChunks.push(decoder.end());
            return parseSessionHeaderCandidate(lineChunks.join("")) ?? null;
        }
        scannedBytes += bytesRead;
        const chunk = decoder.write(buffer.subarray(0, bytesRead));
        let lineStart = 0;
        let newlineIndex = chunk.indexOf("\n", lineStart);
        while (newlineIndex !== -1) {
            lineChunks.push(chunk.slice(lineStart, newlineIndex));
            const header = parseSessionHeaderCandidate(lineChunks.join(""));
            if (header !== undefined)
                return header;
            lineChunks.length = 0;
            lineStart = newlineIndex + 1;
            newlineIndex = chunk.indexOf("\n", lineStart);
        }
        lineChunks.push(chunk.slice(lineStart));
    }
    // Probe for EOF so a final header without a newline is allowed when it ends
    // exactly at the scan limit. Any additional byte exceeds the bounded scan.
    const probe = Buffer.allocUnsafe(1);
    if (readSync(fd, probe, 0, probe.length, scannedBytes) === 0) {
        lineChunks.push(decoder.end());
        return parseSessionHeaderCandidate(lineChunks.join("")) ?? null;
    }
    throw new SessionHeaderScanLimitError(filePath);
}
function readSessionHeader(filePath) {
    const fd = openSync(filePath, "r");
    try { return readSessionHeaderFromFile(fd, filePath); }
    finally {
        closeSync(fd);
    }
}
function getSessionHeaderCwd(header) {
    const cwd = header.cwd;
    return typeof cwd === "string" ? cwd : undefined;
}
function sessionCwdMatches(cwd, resolvedCwd) {
    if (!cwd || !isAbsolute(cwd)) return false;
    try {
        // A child can report the physical cwd for an alias such as macOS /var.
        return resolvePath(cwd) === resolvedCwd || realpathSync.native(cwd) === realpathSync.native(resolvedCwd);
    } catch { return false; }
}
/** Exported for testing */
export function findMostRecentSession(sessionDir, cwd) {
    const dir = normalizePath(sessionDir);
    const resolvedCwd = cwd ? resolvePath(cwd) : undefined;
    let names;
    try { names = readdirSync(dir); } catch { return null; }
    const files = [];
    for (const name of names) {
        if (!name.endsWith(".jsonl")) continue;
        const path = join(dir, name);
        try {
            const stats = lstatSync(path, { bigint: true });
            if (stats.isFile()) files.push({ path, mtime: stats.mtimeNs });
        } catch { /* A disappearing entry must not hide other sessions. */ }
    }
    // Stop at the first usable header, even in a directory with years of history.
    files.sort((a, b) => Number(b.mtime - a.mtime));
    for (const { path } of files) {
        try {
            const fd = openSync(path, discoveryFlags);
            try {
                if (!fstatSync(fd).isFile()) continue;
                const header = readSessionHeaderFromFile(fd, path);
                if (header && (!resolvedCwd || sessionCwdMatches(getSessionHeaderCwd(header), resolvedCwd))) return path;
            } finally { closeSync(fd); }
        } catch { /* Unreadable or oversized header. */ }
    }
    return null;
}
function isMessageWithContent(message) {
    return typeof message?.role === "string" && "content" in message;
}
function extractTextContent(message) {
    const content = message.content;
    if (typeof content === "string") {
        return content;
    }
    if (!Array.isArray(content))
        return "";
    return content
        .filter((block) => block?.type === "text")
        .map((block) => block.text)
        .join(" ");
}
function getMessageActivityTime(entry) {
    const message = entry.message;
    if (!isMessageWithContent(message))
        return undefined;
    if (message.role !== "user" && message.role !== "assistant")
        return undefined;
    const msgTimestamp = message.timestamp;
    if (typeof msgTimestamp === "number") {
        return msgTimestamp;
    }
    const t = new Date(entry.timestamp).getTime();
    return Number.isNaN(t) ? undefined : t;
}
async function buildSessionInfo(filePath, resolvedCwd, headerOnly) {
    try {
        const stats = await lstat(filePath);
        if (!stats.isFile()) return null;
        let header = null;
        let messageCount = 0;
        let firstMessage = "";
        const allMessages = [];
        let name;
        let lastActivityTime;
        for await (const line of readSessionLines(filePath, headerOnly)) {
            const entry = parseSessionEntryLine(line);
            if (!entry)
                continue;
            if (!header) {
                if (entry.type !== "session" || typeof entry.id !== "string" || !entry.id) return null;
                const cwd = getSessionHeaderCwd(entry);
                if (resolvedCwd && !sessionCwdMatches(cwd, resolvedCwd)) return null;
                if (headerOnly) return { path: filePath, id: entry.id, cwd: cwd ?? "" };
                header = entry;
                continue;
            }
            // Extract session name (use latest, including explicit clears)
            if (entry.type === "session_info") {
                name = typeof entry.name === "string" ? entry.name.trim() || undefined : undefined;
            }
            if (entry.type !== "message")
                continue;
            messageCount++;
            const activityTime = getMessageActivityTime(entry);
            if (typeof activityTime === "number") {
                lastActivityTime = Math.max(lastActivityTime ?? 0, activityTime);
            }
            const message = entry.message;
            if (!isMessageWithContent(message))
                continue;
            if (message.role !== "user" && message.role !== "assistant")
                continue;
            const textContent = extractTextContent(message);
            if (!textContent)
                continue;
            allMessages.push(textContent);
            if (!firstMessage && message.role === "user") {
                firstMessage = textContent;
            }
        }
        if (!header)
            return null;
        const cwd = typeof header.cwd === "string" ? header.cwd : "";
        const parentSessionPath = header.parentSession;
        const headerTime = typeof header.timestamp === "string" ? new Date(header.timestamp).getTime() : NaN;
        const modified = typeof lastActivityTime === "number" && lastActivityTime > 0
            ? new Date(lastActivityTime)
            : !Number.isNaN(headerTime)
                ? new Date(headerTime)
                : stats.mtime;
        return {
            path: filePath,
            id: header.id,
            cwd,
            name,
            parentSessionPath,
            created: new Date(header.timestamp),
            modified,
            messageCount,
            firstMessage: firstMessage || "(no messages)",
            allMessagesText: allMessages.join(" "),
        };
    }
    catch {
        return null;
    }
}
const MAX_CONCURRENT_SESSION_INFO_LOADS = 10;
async function sessionFiles(dir) {
    try {
        return (await readdir(dir)).filter(name => name.endsWith(".jsonl")).map(name => join(dir, name));
    } catch { return []; }
}
async function discoverSessions(dir, { cwd, headerOnly = false, onProgress, excludeDir } = {}) {
    const files = [];
    if (dir) {
        for (const file of await sessionFiles(dir)) files.push(file);
    } else {
        const root = getSessionsDir();
        let entries;
        try { entries = await readdir(root, { withFileTypes: true }); } catch { return []; }
        for (const entry of entries) {
            const child = join(root, entry.name);
            if (child === excludeDir || !(entry.isDirectory() || entry.isSymbolicLink())) continue;
            for (const file of await sessionFiles(child)) files.push(file);
        }
    }
    const results = new Array(files.length);
    let next = 0, loaded = 0;
    // A fixed pool avoids adding a new Promise.race listener to every long read
    // each time a short read finishes. Preserve file order for equal timestamps.
    async function worker() {
        while (next < files.length) {
            const index = next++;
            results[index] = await buildSessionInfo(files[index], cwd, headerOnly);
            onProgress?.(++loaded, files.length);
        }
    }
    await Promise.all(Array.from({ length: Math.min(files.length, MAX_CONCURRENT_SESSION_INFO_LOADS) }, worker));
    const sessions = results.filter(Boolean);
    return headerOnly ? sessions : sessions.sort((a, b) => b.modified.getTime() - a.modified.getTime());
}

/** Resolve IDs without loading message bodies. A project can share its encoded directory with another. */
export async function findSessionById(id, cwd, sessionDir, exactLocal = false) {
    const dir = sessionDir ? normalizePath(sessionDir) : getDefaultSessionDirPath(cwd);
    const resolvedCwd = resolvePath(cwd);
    const nearby = await discoverSessions(dir, { headerOnly: true });
    const select = (sessions, type) => {
        const exact = sessions.filter(s => s.id === id);
        const matches = exact.length || exactLocal ? exact : sessions.filter(s => s.id.startsWith(id));
        if (matches.length > 1) {
            const advice = exact.length ? "Use the transcript path." : "Use a longer ID or the transcript path.";
            throw Object.assign(new Error("Multiple sessions match this ID. " + advice), { code: "AMBIGUOUS_SESSION" });
        }
        return matches.length ? { type, ...matches[0] } : undefined;
    };
    // The desktop owns a dedicated folder per session, even if its project moved.
    const desktop = exactLocal && process.env.PI_DESKTOP_SESSION === "1" && sessionDir &&
        basename(dir) === id && basename(dirname(dir)) === "transcripts";
    const local = select(desktop ? nearby : nearby.filter(s => sessionCwdMatches(s.cwd, resolvedCwd)), "local");
    if (local || exactLocal) return local;
    const others = sessionDir ? [] : await discoverSessions(undefined, { headerOnly: true, excludeDir: dir });
    return select(nearby.concat(others), "global");
}
/**
 * Manages conversation sessions as append-only trees stored in JSONL files.
 *
 * Each session entry has an id and parentId forming a tree structure. The "leaf"
 * pointer tracks the current position. Appending creates a child of the current leaf.
 * Branching moves the leaf to an earlier entry, allowing new branches without
 * modifying history.
 *
 * Use buildSessionContext() to get the resolved message list for the LLM, which
 * handles compaction summaries and follows the path from root to current leaf.
 */
export class SessionManager {
    sessionId = "";
    sessionFile;
    sessionDir;
    cwd;
    persist;
    flushed = false;
    persistenceError;
    fileEntries = [];
    entriesRevision = 0;
    accountingRevision = 0;
    accountingView;
    externalAccountingListeners = new Set();
    byId = new Map();
    labelsById = new Map();
    labelTimestampsById = new Map();
    leafId = null;
    constructor(cwd, sessionDir, sessionFile, persist, newSessionOptions, preloadedFileEntries) {
        this.cwd = resolvePath(cwd);
        this.sessionDir = normalizePath(sessionDir);
        this.persist = persist;
        if (persist && this.sessionDir && !existsSync(this.sessionDir)) {
            mkdirSync(this.sessionDir, { recursive: true, mode: 0o700 });
        }
        if (sessionFile) {
            this._setSessionFile(sessionFile, preloadedFileEntries);
        }
        else if (preloadedFileEntries?.length) {
            this._loadEntries(preloadedFileEntries, newSessionOptions);
        }
        else {
            this.newSession(newSessionOptions);
        }
    }
    /** Switch to a different session file (used for resume and branching) */
    setSessionFile(sessionFile) {
        this._setSessionFile(sessionFile);
    }
    _setSessionFile(sessionFile, preloadedFileEntries) {
        this._releaseAccountingView();
        this.sessionFile = resolvePath(sessionFile);
        return withSessionWriteLock(this.sessionFile, () => {
            if (existsSync(this.sessionFile)) {
                const identity = lstatSync(this.sessionFile, { bigint: true, throwIfNoEntry: false });
                // Discovery's preload may be stale. Read, migrate, and initialize
                // under one ownership interval so no accepted tail is overwritten.
                let incomplete = false;
                const entries = loadEntriesUnlocked(this.sessionFile, true, undefined, () => { incomplete = true; });
                // If file was empty, initialize it with a valid session header. If it was
                // non-empty but did not parse as a pi session, fail without modifying it.
                if (entries.length === 0) {
                    const explicitPath = this.sessionFile;
                    if (statSync(explicitPath).size > 0) {
                        throw new Error(`Session file is not a valid ${APP_NAME} session: ${explicitPath}`);
                    }
                    this.newSession();
                    this.sessionFile = explicitPath;
                    const written = this._rewriteFileUnlocked();
                    this.flushed = true;
                    if (written && identity?.isFile()) this._trackWrittenAccountingView(written);
                    return;
                }
                const migrated = this._loadEntries(entries);
                this.flushed = true;
                if (identity?.isFile()) this._trackWrittenAccountingView(migrated ?? identity);
                if (incomplete && this.accountingView) this._setAccountingIncomplete(this.accountingView);
            }
            else {
                const explicitPath = this.sessionFile;
                this.newSession();
                this.sessionFile = explicitPath; // preserve explicit path from --session flag
            }
        });
    }
    newSession(options) {
        this._releaseAccountingView();
        this.persistenceError = undefined;
        if (options?.id !== undefined) {
            assertValidSessionId(options.id);
        }
        this.sessionId = options?.id ?? createSessionId();
        const timestamp = new Date().toISOString();
        const header = {
            type: "session",
            version: CURRENT_SESSION_VERSION,
            id: this.sessionId,
            timestamp,
            cwd: this.cwd,
            parentSession: options?.parentSession,
        };
        this._replaceEntries([header]);
        this.byId.clear();
        this.labelsById.clear();
        this.labelTimestampsById.clear();
        this.leafId = null;
        this.flushed = false;
        if (this.persist) {
            const fileTimestamp = timestamp.replace(/[:.]/g, "-");
            this.sessionFile = join(this.getSessionDir(), `${fileTimestamp}_${this.sessionId}.jsonl`);
        }
        return this.sessionFile;
    }
    /** Returns the new file's stat when an old format was rewritten. A caller with a session file holds its lock. */
    _loadEntries(entries, options) {
        this.persistenceError = undefined;
        let migrated;
        const header = entries.find((e) => e.type === "session");
        if (header) {
            this._replaceEntries(entries);
            this.sessionId = header.id;
            if (migrateToCurrentVersion(this.fileEntries)) migrated = this._rewriteFileUnlocked();
        }
        else {
            this.newSession(options);
            this._replaceEntries(this.fileEntries.concat(entries));
        }
        this._buildIndex();
        return migrated;
    }
    _replaceEntries(entries) {
        this.fileEntries = entries;
        this.entriesRevision++;
    }
    _trackAccountingView(identity) {
        if (!this.persist || !this.sessionFile) return;
        const key = accountingViewKey(this.sessionFile, this.sessionId, identity);
        const ref = new WeakRef(this);
        let views = accountingViews.get(key);
        if (!views) accountingViews.set(key, views = new Set());
        views.add(ref);
        this.accountingView = { key, ref, identity, file: this.sessionFile, sessionId: this.sessionId,
            revision: identity, retry: 0 };
        accountingViewFinalizer.register(this, this.accountingView, this);
        this._watchAccountingView();
    }
    _trackWrittenAccountingView(previous) {
        // A watch is optional. A failed post-commit observation cannot turn a
        // successfully persisted session into a failed flush.
        try {
            const identity = lstatSync(this.sessionFile, { bigint: true, throwIfNoEntry: false });
            if (identity?.isFile() && (!previous || matchesAccountingOwner(identity, previous))) this._trackAccountingView(identity);
        }
        catch { }
    }
    _releaseAccountingView() {
        if (!this.accountingView) return;
        releaseAccountingView(this.accountingView);
        accountingViewFinalizer.unregister(this);
        this.accountingView = undefined;
    }
    /** Observe durably committed receipts from another open view of this file. */
    subscribeExternalAccountingReceipts(listener) {
        this.externalAccountingListeners.add(listener);
        this._watchAccountingView();
        return () => {
            this.externalAccountingListeners.delete(listener);
            if (!this.externalAccountingListeners.size && this.accountingView) stopAccountingWatch(this.accountingView);
        };
    }
    _watchAccountingView() {
        const view = this.accountingView;
        if (!view || view.watcher || !this.externalAccountingListeners.size) return;
        const name = basename(view.file);
        // The directory watch survives a file rename, so identity is checked
        // before adoption and a replacement never inherits the old cursor.
        try {
            view.watcher = watch(dirname(view.file), { persistent: false }, (_event, changed) => {
                if (!changed || changed === name || (view.retry && changed === `${name}.write-lock`)) {
                    view.ref.deref()?._scheduleAccountingRefresh(view);
                }
            });
            view.watcher.on("error", () => stopAccountingWatch(view));
            this._scheduleAccountingRefresh(view);
        }
        catch { stopAccountingWatch(view); }
    }
    _scheduleAccountingRefresh(view, delay = 30) {
        if (this.accountingView !== view || !view.watcher) return;
        view.dirty = true;
        if (view.timer || view.reading) return;
        view.timer = setTimeout(() => {
            view.timer = undefined;
            void view.ref.deref()?._refreshAccountingView(view);
        }, delay);
        view.timer.unref();
    }
    _advanceAccountingView(entry, commit) {
        const view = this.accountingView;
        if (!view || !commit || !matchesAccountingOwner(commit.before, view.identity)) return;
        if (commit.after && view.rejected && sameSessionReadStat(commit.before, view.rejected)) {
            view.rejected = commit.after;
            return;
        }
        // A known local append can advance only the exact observed generation.
        // If an unknown revision precedes it, replay it in physical order.
        if (!commit.after || !sameSessionReadStat(commit.before, view.revision)) {
            this._scheduleAccountingRefresh(view);
            return;
        }
        view.revision = commit.after;
        if (view.entries) view.entries.push(entry);
    }
    async _refreshAccountingView(view) {
        if (this.accountingView !== view || !view.watcher) return;
        view.dirty = false;
        view.reading = true;
        let expected;
        const start = view.revision;
        try {
            const observed = await lstat(view.file, { bigint: true, throwIfNoEntry: false });
            if (this.accountingView !== view || !view.watcher) return;
            if (!matchesAccountingOwner(observed, view.identity)) {
                this._setAccountingIncomplete(view);
                stopAccountingWatch(view);
                return;
            }
            if (sameSessionReadStat(observed, view.revision) || (view.rejected && sameSessionReadStat(observed, view.rejected))) {
                view.retry = 0;
                return;
            }
            // Observe a completed commit, then verify the same revision on
            // the opened descriptor without holding the lock through I/O.
            expected = withSessionWriteLock(view.file, () => lstatSync(view.file, { bigint: true, throwIfNoEntry: false }), { wait: false });
            if (!matchesAccountingOwner(expected, view.identity)) {
                this._setAccountingIncomplete(view);
                stopAccountingWatch(view);
                return;
            }
            if (view.revision !== start || sameSessionReadStat(expected, start)) return;
            const entries = await readAccountingLedger(view.file, view.sessionId, expected);
            if (this.accountingView !== view || !view.watcher || view.revision !== start) return;
            const current = lstatSync(view.file, { bigint: true, throwIfNoEntry: false });
            verifySessionReadStat(current, expected);
            view.entries = entries;
            view.revision = expected;
            view.rejected = undefined;
            view.incomplete = false;
            view.retry = 0;
            this.accountingRevision++;
            this._notifyExternalAccounting();
        }
        catch (error) {
            if (this.accountingView !== view || !view.watcher) return;
            if (error instanceof AccountingOwnerChanged) {
                this._setAccountingIncomplete(view);
                stopAccountingWatch(view);
            } else if (["ESESSIONBUSY", "SESSION_READ_CHANGED"].includes(error?.code) && view.retry < 6) {
                view.retry++;
                view.dirty = true;
            } else {
                if (["SESSION_READ_BYTE_LIMIT", "SESSION_READ_RECORD_LIMIT", "SESSION_READ_INVALID_RECORD"].includes(error?.code)) view.rejected = expected;
                this._setAccountingIncomplete(view);
            }
        }
        finally {
            view.reading = false;
            if (view.dirty) this._scheduleAccountingRefresh(view, Math.min(500, 30 * 2 ** view.retry));
        }
    }
    _setAccountingIncomplete(view) {
        if (view.incomplete) return;
        view.incomplete = true;
        this.accountingRevision++;
        this._notifyExternalAccounting();
    }
    _notifyExternalAccounting(entry) {
        for (const listener of this.externalAccountingListeners) {
            try { listener(entry); } catch { /* The receipt is already durable. */ }
        }
    }
    _buildIndex() {
        this.byId.clear();
        this.labelsById.clear();
        this.labelTimestampsById.clear();
        this.leafId = null;
        for (const entry of this.fileEntries) {
            if (entry.type === "session")
                continue;
            this.byId.set(entry.id, entry);
            if (!isAccountingOnlySessionEntry(entry)) this.leafId = entry.id;
            if (entry.type === "label") {
                if (entry.label) {
                    this.labelsById.set(entry.targetId, entry.label);
                    this.labelTimestampsById.set(entry.targetId, entry.timestamp);
                }
                else {
                    this.labelsById.delete(entry.targetId);
                    this.labelTimestampsById.delete(entry.targetId);
                }
            }
        }
    }
    _rewriteFile() {
        if (!this.persist || !this.sessionFile)
            return;
        return withSessionWriteLock(this.sessionFile, () => {
            // A flushed file already holds every entry, perhaps more from another writer,
            // and replacing it would orphan receipts bound to that file.
            if (this.flushed && statSync(this.sessionFile, { throwIfNoEntry: false })?.size) return;
            return this._rewriteFileUnlocked();
        });
    }
    _rewriteFileUnlocked() {
        if (!this.persist || !this.sessionFile) return;
        return replaceSessionFile(this.sessionFile, this.fileEntries);
    }
    isPersisted() {
        return this.persist;
    }
    getCwd() {
        return this.cwd;
    }
    getSessionDir() {
        return this.sessionDir;
    }
    usesDefaultSessionDir() {
        return this.sessionDir === getDefaultSessionDirPath(this.cwd);
    }
    getSessionId() {
        return this.sessionId;
    }
    getSessionFile() {
        return this.sessionFile;
    }
    _persist(entry, durable = false, accountingOwner) {
        if (!this.persist || !this.sessionFile)
            return;
        if (this.persistenceError) throw this.persistenceError;
        if (this.flushed) {
            return withSessionWriteLock(this.sessionFile, () => {
                const verifyOwner = () => {
                    if (!matchesAccountingOwner(lstatSync(this.sessionFile, { bigint: true, throwIfNoEntry: false }), accountingOwner)) {
                        throw new AccountingOwnerChanged();
                    }
                };
                let fd;
                if (accountingOwner) {
                    verifyOwner();
                    try {
                        fd = openSync(this.sessionFile, constants.O_RDWR | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK);
                    }
                    catch (error) {
                        if (error.code === "ENOENT" || error.code === "ELOOP") throw new AccountingOwnerChanged();
                        throw error;
                    }
                }
                else if (statSync(this.sessionFile, { throwIfNoEntry: false })?.size) {
                    // No O_CREAT: a file removed just now fails the append instead of starting without a header.
                    fd = openSync(this.sessionFile, constants.O_WRONLY | constants.O_APPEND);
                }
                else {
                    // Removed or emptied underneath us: write the whole history, this entry included.
                    this._releaseAccountingView();
                    this._trackWrittenAccountingView(this._rewriteFileUnlocked());
                    return;
                }
                let before, after, line, bytes;
                try {
                    before = fstatSync(fd, { bigint: true });
                    if (accountingOwner && (!matchesAccountingOwner(before, accountingOwner) ||
                        readSessionHeaderFromFile(fd, this.sessionFile)?.id !== this.sessionId)) {
                        throw new AccountingOwnerChanged();
                    }
                    line = `${JSON.stringify(entry)}\n`;
                    bytes = Buffer.from(line);
                    writeFileSync(fd, bytes);
                    if (durable) fsyncSync(fd);
                    if (accountingOwner) verifyOwner();
                }
                catch (error) {
                    // A failed/partial append is not an accepted history entry.
                    // Refuse further writes if restoring the prior tail also fails.
                    try { if (before && line !== undefined) { cutAppend(fd, this.sessionFile, before); if (durable) fsyncSync(fd); } }
                    catch (rollback) { this.persistenceError = new Error(`Session persistence rollback failed: ${rollback.message}`, { cause: error }); }
                    throw this.persistenceError ?? error;
                }
                finally {
                    if (bytes && (this.accountingView || accountingOwner)) {
                        try {
                            const written = fstatSync(fd, { bigint: true });
                            if (written.size === before.size + BigInt(bytes.length)) after = written;
                        }
                        catch { /* Remain at the last observed revision. */ }
                    }
                    // fsync, when requested, is the commit point. A later close
                    // error must not roll memory back and replay a committed receipt.
                    try { closeSync(fd); }
                    catch (error) { console.warn(`Session file close failed: ${error.message}`); }
                }
                return { before, after, line: accountingOwner ? line : undefined };
            });
        }
        const hasConversation = this.fileEntries.some((e) => e.type === "message" && (e.message.role === "user" || e.message.role === "assistant"));
        if (!hasConversation)
            return;
        this.flush();
    }
    /** Persist buffered history before acknowledging an externally durable receipt. */
    flush() {
        if (!this.persist || !this.sessionFile || this.flushed) return;
        if (this.persistenceError) throw this.persistenceError;
        return withSessionWriteLock(this.sessionFile, () => {
            const fd = openSync(this.sessionFile, "wx", 0o600);
            let written;
            try {
                for (const e of this.fileEntries) {
                    writeFileSync(fd, `${JSON.stringify(e)}\n`);
                }
                fsyncSync(fd);
                try { written = fstatSync(fd, { bigint: true }); } catch { /* Only used to start watching. */ }
                syncDirectory(dirname(this.sessionFile));
            }
            catch (error) {
                // This wx open created the path. A failed first flush must not
                // poison every future attempt with an incomplete EEXIST file.
                try { unlinkSync(this.sessionFile); }
                catch (cleanup) { this.persistenceError = new Error(`Session flush cleanup failed: ${cleanup.message}`, { cause: error }); }
                throw this.persistenceError ?? error;
            }
            finally {
                try { closeSync(fd); }
                catch (error) { console.warn(`Session file close failed: ${error.message}`); }
            }
            this.flushed = true;
            if (written) this._trackWrittenAccountingView(written);
        });
    }
    _appendEntry(entry, durable = false, accountingOwner) {
        const previousLeaf = this.leafId;
        this.fileEntries.push(entry);
        this.byId.set(entry.id, entry);
        if (!isAccountingOnlySessionEntry(entry)) this.leafId = entry.id;
        let commit;
        try { commit = this._persist(entry, durable, accountingOwner); }
        catch (error) {
            this.fileEntries.pop();
            this.byId.delete(entry.id);
            this.leafId = previousLeaf;
            throw error;
        }
        this.entriesRevision++;
        this._advanceAccountingView(entry, commit);
        return commit;
    }
    /** Append a message as child of current leaf, then advance leaf. Returns entry id.
     * Does not allow writing CompactionSummaryMessage and BranchSummaryMessage directly.
     * Reason: we want these to be top-level entries in the session, not message session entries,
     * so it is easier to find them.
     * These need to be appended via appendCompaction() and appendBranchSummary() methods.
     */
    appendMessage(message, { durable = false } = {}) {
        if (durable) this.flush();
        const entry = {
            type: "message",
            id: generateId(this.byId),
            parentId: this.leafId,
            timestamp: new Date().toISOString(),
            message,
        };
        this._appendEntry(entry, durable);
        return entry.id;
    }
    /** Append a thinking level change as child of current leaf, then advance leaf. Returns entry id. */
    appendThinkingLevelChange(thinkingLevel) {
        const entry = {
            type: "thinking_level_change",
            id: generateId(this.byId),
            parentId: this.leafId,
            timestamp: new Date().toISOString(),
            thinkingLevel,
        };
        this._appendEntry(entry);
        return entry.id;
    }
    /** Append a model change as child of current leaf, then advance leaf. Returns entry id. */
    appendModelChange(provider, modelId) {
        const entry = {
            type: "model_change",
            id: generateId(this.byId),
            parentId: this.leafId,
            timestamp: new Date().toISOString(),
            provider,
            modelId,
        };
        this._appendEntry(entry);
        return entry.id;
    }
    /** Append a compaction summary as child of current leaf, then advance leaf. Returns entry id. */
    appendCompaction(summary, firstKeptEntryId, tokensBefore, details, fromHook, usage) {
        const entry = {
            type: "compaction",
            id: generateId(this.byId),
            parentId: this.leafId,
            timestamp: new Date().toISOString(),
            summary,
            firstKeptEntryId,
            tokensBefore,
            details,
            usage,
            fromHook,
        };
        this._appendEntry(entry);
        return entry.id;
    }
    /** Append a custom entry (for extensions) as child of current leaf, then advance leaf. Returns entry id. */
    appendCustomEntry(customType, data) {
        const entry = {
            type: "custom",
            customType,
            data,
            id: generateId(this.byId),
            parentId: this.leafId,
            timestamp: new Date().toISOString(),
        };
        const recovered = isRecoveredChildCost(entry);
        if (recovered) {
            if (data.recoveredForSessionId !== this.sessionId) throw new Error("Recovered child cost belongs to a different session");
            this.flush();
        }
        this._appendEntry(entry, recovered);
        return entry.id;
    }
    /** Persist summary accounting without creating a navigable branch node. */
    appendSummaryUsageReceipt(data, parentId = this.leafId) {
        return this._appendAccountingReceipt("auxiliary-model-usage-v1", data, parentId);
    }
    _appendAccountingReceipt(customType, data, parentId, accountingOwner) {
        this.flush();
        const entry = {
            type: "custom", customType, accountingOnly: true,
            id: accountingOwner ? randomUUID() : generateId(this.byId), parentId, timestamp: new Date().toISOString(), data,
        };
        const commit = this._appendEntry(entry, true, accountingOwner);
        if (commit?.line) {
            const views = accountingViews.get(accountingViewKey(this.sessionFile, this.sessionId, accountingOwner));
            const adopted = [];
            for (const ref of views ?? []) {
                const view = ref.deref();
                if (!view || view === this || view.sessionFile !== this.sessionFile || view.sessionId !== this.sessionId || view.byId.has(entry.id)) continue;
                const recorded = JSON.parse(commit.line);
                view.fileEntries.push(recorded);
                view.byId.set(recorded.id, recorded);
                view.entriesRevision++;
                view._advanceAccountingView(recorded, commit);
                adopted.push({ view, recorded });
            }
            // Stage the append in all views before notifying reentrant listeners.
            for (const { view, recorded } of adopted) {
                view._notifyExternalAccounting(recorded);
            }
        }
        return entry;
    }
    /** Capture an accounting owner before the request can outlive this runtime. */
    bindAccountingReceipt(customType) {
        if (!accountingReceiptTypes.has(customType)) throw new TypeError("Unsupported accounting receipt type");
        const sessionId = this.sessionId, file = this.sessionFile, parentId = this.leafId;
        let identity = file && lstatSync(file, { bigint: true, throwIfNoEntry: false });
        const unavailable = file && (this.flushed || identity) && !identity?.isFile();
        return data => {
            if (unavailable || this.sessionId !== sessionId || this.sessionFile !== file) return undefined;
            try {
                if (file && !identity) {
                    this.flush();
                    identity = lstatSync(file, { bigint: true, throwIfNoEntry: false });
                    if (!identity?.isFile()) return undefined;
                }
                return this._appendAccountingReceipt(customType, data, parentId, identity);
            }
            catch (error) {
                if (error instanceof AccountingOwnerChanged) return undefined;
                throw error;
            }
        };
    }
    /** Append a session info entry (e.g., display name). Returns entry id. */
    appendSessionInfo(name) {
        const sanitizedName = name.replace(/[\r\n]+/g, " ").trim();
        const entry = {
            type: "session_info",
            id: generateId(this.byId),
            parentId: this.leafId,
            timestamp: new Date().toISOString(),
            name: sanitizedName,
        };
        this._appendEntry(entry);
        return entry.id;
    }
    /** Get the current session name from the latest session_info entry, if any. */
    getSessionName() {
        // Walk entries in reverse to find the latest session_info entry.
        // Empty names explicitly clear the session title.
        for (let i = this.fileEntries.length - 1; i >= 0; i--) {
            const entry = this.fileEntries[i];
            if (entry.type === "session_info") {
                return entry.name?.trim() || undefined;
            }
        }
        return undefined;
    }
    /**
     * Append a custom message entry (for extensions) that participates in LLM context.
     * @param customType Extension identifier for filtering on reload
     * @param content Message content (string or TextContent/ImageContent array)
     * @param display Whether to show in TUI (true = styled display, false = hidden)
     * @param details Optional extension-specific metadata (not sent to LLM)
     * @returns Entry id
     */
    appendCustomMessageEntry(customType, content, display, details, excludeFromContext = false, durable = false) {
        // Persist prior buffered history first, before this receipt can be
        // mistaken for accepted by getBranch()/restore after a failed write.
        if (durable) this.flush();
        const entry = {
            type: "custom_message",
            customType,
            content,
            display,
            details,
            ...(excludeFromContext ? { excludeFromContext: true } : {}),
            id: generateId(this.byId),
            parentId: this.leafId,
            timestamp: new Date().toISOString(),
        };
        this._appendEntry(entry, durable);
        return entry.id;
    }
    // =========================================================================
    // Tree Traversal
    // =========================================================================
    getLeafId() {
        return this.leafId;
    }
    getLeafEntry() {
        return this.leafId ? this.byId.get(this.leafId) : undefined;
    }
    getEntry(id) {
        return this.byId.get(id);
    }
    /**
     * Get all direct children of an entry.
     */
    getChildren(parentId) {
        const children = [];
        for (const entry of this.byId.values()) {
            if (entry.parentId === parentId) {
                children.push(entry);
            }
        }
        return children;
    }
    /**
     * Get the label for an entry, if any.
     */
    getLabel(id) {
        return this.labelsById.get(id);
    }
    /**
     * Set or clear a label on an entry.
     * Labels are user-defined markers for bookmarking/navigation.
     * Pass undefined or empty string to clear the label.
     */
    appendLabelChange(targetId, label) {
        if (!this.byId.has(targetId)) {
            throw new Error(`Entry ${targetId} not found`);
        }
        const entry = {
            type: "label",
            id: generateId(this.byId),
            parentId: this.leafId,
            timestamp: new Date().toISOString(),
            targetId,
            label,
        };
        this._appendEntry(entry);
        if (label) {
            this.labelsById.set(targetId, label);
            this.labelTimestampsById.set(targetId, entry.timestamp);
        }
        else {
            this.labelsById.delete(targetId);
            this.labelTimestampsById.delete(targetId);
        }
        return entry.id;
    }
    /**
     * Walk from entry to root, returning all entries in path order.
     * Includes all entry types (messages, compaction, model changes, etc.).
     * Use buildSessionContext() to get the resolved messages for the LLM.
     */
    getBranch(fromId) {
        const startId = fromId ?? this.leafId;
        return walkSessionPath(this.byId, startId ? this.byId.get(startId) : undefined);
    }
    /**
     * Build the active, compaction-aware entry list for context/rendering.
     * Uses tree traversal from current leaf.
     */
    buildContextEntries() {
        return contextEntriesFromPath(this.getBranch());
    }
    /**
     * Build the session context (what gets sent to the LLM).
     * Uses tree traversal from current leaf.
     */
    buildSessionContext() {
        return sessionContextFromPath(this.getBranch());
    }
    /**
     * Get session header.
     */
    getHeader() {
        const h = this.fileEntries.find((e) => e.type === "session");
        return h ? h : null;
    }
    /**
     * Get all session entries (excludes header). Returns a shallow copy.
     * The session is append-only: use appendXXX() to add entries, branch() to
     * change the leaf pointer. Entries cannot be modified or deleted.
     */
    getEntries() {
        return this.fileEntries.filter(entry => entry.type !== "session" &&
            (!isRecoveredChildCost(entry) || entry.data.recoveredForSessionId === this.sessionId));
    }
    /** Disk-ordered evidence for billing. This view never becomes agent context. */
    getAccountingEntries() {
        const entries = this.accountingView?.entries;
        if (!entries) return this.getEntries();
        return entries.filter(entry => entry.type !== "session" &&
            (!isRecoveredChildCost(entry) || entry.data.recoveredForSessionId === this.sessionId));
    }
    getAccountingEntriesRevision() {
        return this.entriesRevision + this.accountingRevision;
    }
    isAccountingIncomplete() {
        return this.accountingView?.incomplete === true;
    }
    /** Changes after an accepted append or ledger replacement, not a leaf move. */
    getEntriesRevision() {
        return this.entriesRevision;
    }
    /**
     * Get the session as a tree structure. Returns a shallow defensive copy of all entries.
     * A well-formed session has exactly one root (first entry with parentId === null).
     * Orphaned entries (broken parent chain) are also returned as roots.
     */
    getTree() {
        const entries = this.getEntries().filter(entry => !isAccountingOnlySessionEntry(entry));
        const nodeMap = new Map();
        const roots = [];
        // Create nodes with resolved labels
        for (const entry of entries) {
            const label = this.labelsById.get(entry.id);
            const labelTimestamp = this.labelTimestampsById.get(entry.id);
            nodeMap.set(entry.id, { entry, children: [], label, labelTimestamp });
        }
        // Build tree
        for (const entry of entries) {
            const node = nodeMap.get(entry.id);
            if (entry.parentId === null || entry.parentId === entry.id) {
                roots.push(node);
            }
            else {
                const parent = nodeMap.get(entry.parentId);
                if (parent) {
                    parent.children.push(node);
                }
                else {
                    // Orphan - treat as root
                    roots.push(node);
                }
            }
        }
        // Sort children by timestamp (oldest first, newest at bottom)
        // Use iterative approach to avoid stack overflow on deep trees
        const stack = [...roots];
        while (stack.length > 0) {
            const node = stack.pop();
            node.children.sort((a, b) => new Date(a.entry.timestamp).getTime() - new Date(b.entry.timestamp).getTime());
            stack.push(...node.children);
        }
        return roots;
    }
    // =========================================================================
    // Branching
    // =========================================================================
    /**
     * Start a new branch from an earlier entry.
     * Moves the leaf pointer to the specified entry. The next appendXXX() call
     * will create a child of that entry, forming a new branch. Existing entries
     * are not modified or deleted.
     */
    branch(branchFromId) {
        if (!this.byId.has(branchFromId)) {
            throw new Error(`Entry ${branchFromId} not found`);
        }
        this.leafId = branchFromId;
    }
    /**
     * Reset the leaf pointer to null (before any entries).
     * The next appendXXX() call will create a new root entry (parentId = null).
     * Use this when navigating to re-edit the first user message.
     */
    resetLeaf() {
        this.leafId = null;
    }
    /**
     * Start a new branch with a summary of the abandoned path.
     * Same as branch(), but also appends a branch_summary entry that captures
     * context from the abandoned conversation path.
     */
    branchWithSummary(branchFromId, summary, details, fromHook, usage) {
        if (branchFromId !== null && !this.byId.has(branchFromId)) {
            throw new Error(`Entry ${branchFromId} not found`);
        }
        const previousLeaf = this.leafId;
        const fromId = previousLeaf ?? "root";
        this.leafId = branchFromId;
        const entry = {
            type: "branch_summary",
            id: generateId(this.byId),
            parentId: branchFromId,
            timestamp: new Date().toISOString(),
            fromId,
            summary,
            details,
            usage,
            fromHook,
        };
        try { this._appendEntry(entry); }
        catch (error) { this.leafId = previousLeaf; throw error; }
        return entry.id;
    }
    getBranchAccountingEntries(branch) {
        const branchIds = new Set(branch.map(entry => entry.id));
        const summaryIds = new Set();
        for (const entry of branch) {
            if ((entry.type === "compaction" || entry.type === "branch_summary") && !entry.fromHook && Array.isArray(entry.usage?.summaryReceiptIds)) {
                for (const id of entry.usage.summaryReceiptIds) summaryIds.add(id);
            }
        }
        // A filesystem-attested child correction belongs to its originating file.
        return this.getAccountingEntries().filter(entry => isAccountingOnlySessionEntry(entry) && !isRecoveredChildCost(entry) &&
            (branchIds.has(entry.parentId) || summaryIds.has(entry.data?.id)));
    }
    /**
     * Create a new session file containing only the path from root to the specified leaf.
     * Useful for extracting a single conversation path from a branched session.
     * Returns the new session file path, or undefined if not persisting.
     */
    createBranchedSession(leafId) {
        const previousSessionFile = this.sessionFile;
        const path = this.getBranch(leafId);
        if (path.length === 0) {
            throw new Error(`Entry ${leafId} not found`);
        }
        // Filter out LabelEntry from path - we'll recreate them from the resolved map.
        // Because labels are real tree entries, later entries can be children of labels;
        // removing labels requires re-chaining the retained path to avoid orphaned subtrees.
        const pathWithoutLabels = [];
        const replacementByLabelId = new Map();
        const pendingLabelIds = [];
        let pathParentId = null;
        for (const entry of path) {
            if (entry.type === "label") {
                pendingLabelIds.push(entry.id);
                continue;
            }
            for (const labelId of pendingLabelIds) {
                replacementByLabelId.set(labelId, entry.id);
            }
            pendingLabelIds.length = 0;
            pathWithoutLabels.push(entry.type === "compaction"
                ? {
                    ...entry,
                    parentId: pathParentId,
                    firstKeptEntryId: replacementByLabelId.get(entry.firstKeptEntryId) ?? entry.firstKeptEntryId,
                }
                : { ...entry, parentId: pathParentId });
            pathParentId = entry.id;
        }
        const newSessionId = createSessionId();
        const timestamp = new Date().toISOString();
        const fileTimestamp = timestamp.replace(/[:.]/g, "-");
        const newSessionFile = join(this.getSessionDir(), `${fileTimestamp}_${newSessionId}.jsonl`);
        const header = {
            type: "session",
            version: CURRENT_SESSION_VERSION,
            id: newSessionId,
            timestamp,
            cwd: this.cwd,
            parentSession: this.persist ? previousSessionFile : undefined,
        };
        // Collect labels for entries in the path
        const pathEntryIds = new Set(pathWithoutLabels.map((e) => e.id));
        const accountingEntries = this.getBranchAccountingEntries(path)
            // These requests settle in the original file even after a fork.
            .filter(entry => entry.customType === "auxiliary-model-usage-v1" &&
                (entry.data?.status !== "pending" || !originalSessionPendingReceipts.has(entry.data.owner))).map(entry => ({
            ...entry, parentId: pathEntryIds.has(entry.parentId) ? entry.parentId : null,
        }));
        const labelsToWrite = [];
        for (const [targetId, label] of this.labelsById) {
            if (pathEntryIds.has(targetId)) {
                labelsToWrite.push({ targetId, label, timestamp: this.labelTimestampsById.get(targetId) });
            }
        }
        if (this.persist) {
            // Build label entries
            const lastEntryId = pathWithoutLabels[pathWithoutLabels.length - 1]?.id || null;
            let parentId = lastEntryId;
            const labelEntries = [];
            for (const { targetId, label, timestamp: labelTimestamp } of labelsToWrite) {
                const labelEntry = {
                    type: "label",
                    id: generateId(new Set(pathEntryIds)),
                    parentId,
                    timestamp: labelTimestamp,
                    targetId,
                    label,
                };
                pathEntryIds.add(labelEntry.id);
                labelEntries.push(labelEntry);
                parentId = labelEntry.id;
            }
            this._releaseAccountingView();
            this._replaceEntries([header, ...pathWithoutLabels, ...labelEntries, ...accountingEntries]);
            this.sessionId = newSessionId;
            this.sessionFile = newSessionFile;
            this._buildIndex();
            const hasConversation = this.fileEntries.some((e) => e.type === "message" && (e.message.role === "user" || e.message.role === "assistant"));
            // flush() marks the file written only once it is; after a failure the next append retries.
            this.flushed = false;
            if (hasConversation || accountingEntries.length > 0) this.flush();
            return newSessionFile;
        }
        // In-memory mode: replace current session with the path + labels
        const labelEntries = [];
        let parentId = pathWithoutLabels[pathWithoutLabels.length - 1]?.id || null;
        for (const { targetId, label, timestamp: labelTimestamp } of labelsToWrite) {
            const labelEntry = {
                type: "label",
                id: generateId(new Set([...pathEntryIds, ...labelEntries.map((e) => e.id)])),
                parentId,
                timestamp: labelTimestamp,
                targetId,
                label,
            };
            labelEntries.push(labelEntry);
            parentId = labelEntry.id;
        }
        this._replaceEntries([header, ...pathWithoutLabels, ...labelEntries, ...accountingEntries]);
        this.sessionId = newSessionId;
        this._buildIndex();
        return undefined;
    }
    /**
     * Create a new session.
     * @param cwd Working directory (stored in session header)
     * @param sessionDir Optional session directory. If omitted, uses default (~/.pi/agent/sessions/<encoded-cwd>/).
     */
    static create(cwd, sessionDir, options) {
        const dir = sessionDir ? normalizePath(sessionDir) : getDefaultSessionDir(cwd);
        return new SessionManager(cwd, dir, undefined, true, options);
    }
    /**
     * Open a specific session file.
     * @param path Path to session file
     * @param sessionDir Optional session directory for /new or /branch. If omitted, derives from file's parent.
     * @param cwdOverride Optional cwd override instead of the session header cwd.
     */
    static open(path, sessionDir, cwdOverride) {
        const resolvedPath = resolvePath(path);
        let header = null;
        let preloadedFileEntries;
        if (cwdOverride === undefined && existsSync(resolvedPath)) {
            try {
                header = readSessionHeader(resolvedPath);
            }
            catch (error) {
                if (!(error instanceof SessionHeaderScanLimitError))
                    throw error;
                // The bounded scan is only a discovery optimization. A full load remains
                // authoritative for legacy files with very large headers or prefixes.
                preloadedFileEntries = loadEntriesFromFile(resolvedPath);
                const firstEntry = preloadedFileEntries[0];
                header = firstEntry?.type === "session" ? firstEntry : null;
            }
        }
        const cwd = cwdOverride ?? (header ? getSessionHeaderCwd(header) : undefined) ?? process.cwd();
        // If no sessionDir provided, derive from file's parent directory
        const dir = sessionDir ? normalizePath(sessionDir) : resolve(resolvedPath, "..");
        return new SessionManager(cwd, dir, resolvedPath, true, undefined, preloadedFileEntries);
    }
    /**
     * Continue the most recent session, or create new if none.
     * @param cwd Working directory
     * @param sessionDir Optional session directory. If omitted, uses default (~/.pi/agent/sessions/<encoded-cwd>/).
     */
    static continueRecent(cwd, sessionDir) {
        const dir = sessionDir ? normalizePath(sessionDir) : getDefaultSessionDir(cwd);
        const mostRecent = findMostRecentSession(dir, cwd);
        if (mostRecent) {
            return new SessionManager(cwd, dir, mostRecent, true);
        }
        return new SessionManager(cwd, dir, undefined, true);
    }
    /** Create an in-memory session (no file persistence), optionally from entries held outside the filesystem. */
    static inMemory(cwd = process.cwd(), options, entries) {
        return new SessionManager(cwd, "", undefined, false, options, entries);
    }
    /**
     * Fork a session from another project directory into the current project.
     * Creates a new session in the target cwd with the full history from the source session.
     * @param sourcePath Path to the source session file
     * @param targetCwd Target working directory (where the new session will be stored)
     * @param sessionDir Optional session directory. If omitted, uses default for targetCwd.
     */
    static forkFrom(sourcePath, targetCwd, sessionDir, options) {
        const resolvedSourcePath = resolvePath(sourcePath);
        const resolvedTargetCwd = resolvePath(targetCwd);
        const sourceEntries = loadEntriesFromFile(resolvedSourcePath);
        if (sourceEntries.length === 0) {
            throw new Error(`Cannot fork: source session file is empty or invalid: ${resolvedSourcePath}`);
        }
        const sourceHeader = sourceEntries.find((e) => e.type === "session");
        if (!sourceHeader) {
            throw new Error(`Cannot fork: source session has no header: ${resolvedSourcePath}`);
        }
        const dir = sessionDir ? normalizePath(sessionDir) : getDefaultSessionDir(resolvedTargetCwd);
        if (!existsSync(dir)) {
            mkdirSync(dir, { recursive: true, mode: 0o700 });
        }
        // The new header declares the current format, so old entries are converted first.
        migrateToCurrentVersion(sourceEntries);
        // Create new session file with new ID but forked content
        if (options?.id !== undefined) {
            assertValidSessionId(options.id);
        }
        const newSessionId = options?.id ?? createSessionId();
        const timestamp = new Date().toISOString();
        const fileTimestamp = timestamp.replace(/[:.]/g, "-");
        const newSessionFile = join(dir, `${fileTimestamp}_${newSessionId}.jsonl`);
        // Write new header pointing to source as parent, with updated cwd
        const newHeader = {
            type: "session",
            version: CURRENT_SESSION_VERSION,
            id: newSessionId,
            timestamp,
            cwd: resolvedTargetCwd,
            parentSession: resolvedSourcePath,
        };
        replaceSessionFile(newSessionFile, [newHeader, ...sourceEntries.filter((entry) => entry.type !== "session")]);
        return new SessionManager(resolvedTargetCwd, dir, newSessionFile, true);
    }
    /**
     * List all sessions for a directory.
     * @param cwd Working directory (used to compute default session directory)
     * @param sessionDir Optional session directory. If omitted, uses default (~/.pi/agent/sessions/<encoded-cwd>/).
     * @param onProgress Optional callback for progress updates (loaded, total)
     */
    static async list(cwd, sessionDir, onProgress) {
        const dir = sessionDir ? normalizePath(sessionDir) : getDefaultSessionDir(cwd);
        return discoverSessions(dir, { cwd: resolvePath(cwd), onProgress });
    }
    static async listAll(sessionDirOrOnProgress, onProgress) {
        const dir = typeof sessionDirOrOnProgress === "string" ? normalizePath(sessionDirOrOnProgress) : undefined;
        const progress = typeof sessionDirOrOnProgress === "function" ? sessionDirOrOnProgress : onProgress;
        return discoverSessions(dir, { onProgress: progress });
    }
}
