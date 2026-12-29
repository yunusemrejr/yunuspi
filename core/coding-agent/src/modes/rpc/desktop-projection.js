import { createHash, randomUUID } from 'node:crypto';
import { shortPath, toolKind, toolLine } from './desktop-tool-line.js';

const MAX_LANES = 12;
const isSubagent = name => typeof name === 'string' && name.startsWith('subagent');
const laneText = value => typeof value === 'string' ? value.trim().slice(0, 120) || undefined : undefined;
const laneNumber = value => Number.isFinite(value) && value >= 0 ? value : undefined;

function projectLanes(details, final, isError) {
    const children = new Map();
    const add = (row, position, field) => {
        if (!row || typeof row !== 'object') return;
        const index = Number.isSafeInteger(row.index) && row.index >= 0 ? row.index : position;
        if (!children.has(index)) children.set(index, {});
        children.get(index)[field] = row;
    };
    if (Array.isArray(details?.results)) details.results.slice(0, MAX_LANES).forEach((row, i) => add(row, i, 'result'));
    if (Array.isArray(details?.progress)) details.progress.slice(0, MAX_LANES).forEach((row, i) => add(row, i, 'progress'));
    const lanes = [];
    for (const [index, { result, progress = result?.progress }] of [...children].sort(([a], [b]) => a - b)) {
        const agent = laneText(result?.agent) ?? laneText(progress?.agent);
        if (!agent) continue;
        const status = final ? result?.status ?? progress?.status : progress?.status ?? result?.status;
        const failed = ['failed', 'stopped', 'paused'].includes(status) || result?.timedOut || result?.stopped || (final && (Number.isFinite(result?.exitCode) ? result.exitCode !== 0 : isError));
        const state = failed ? 'error' : status === 'detached' || result?.detached ? 'queued'
            : final || status === 'completed' ? 'done' : status === 'pending' ? 'queued' : 'running';
        const tool = state === 'running' || state === 'error' ? laneText(progress?.failedTool ?? progress?.currentTool) : undefined;
        const kind = toolKind(tool);
        const path = typeof progress?.currentPath === 'string' ? shortPath(progress.currentPath) : undefined;
        const command = kind === 'command' && typeof progress?.currentToolArgs === 'string' ? progress.currentToolArgs.slice(0, 120) : undefined;
        const toolDetail = tool && (path || command) ? laneText(toolLine({ name: tool, args: { path, command } }).detail) : undefined;
        const role = laneText(result?.role), model = laneText(progress?.model) ?? laneText(result?.model);
        const usage = result?.usage;
        const tokens = laneNumber(progress?.tokens) ?? laneNumber(usage?.input + usage?.output);
        const cost = laneNumber(usage?.cost), ms = laneNumber(progress?.durationMs);
        const steps = laneNumber(progress?.toolCount) ?? (Array.isArray(result?.toolCalls) ? result.toolCalls.length : 0);
        lanes.push({ index, agent, ...(role && { role }), ...(model && { model }), state,
            ...(tool && { tool }), ...(toolDetail && { toolDetail }), steps,
            ...(tokens !== undefined && { tokens }), ...(cost !== undefined && { cost }), ...(ms !== undefined && { ms }) });
        if (lanes.length >= MAX_LANES) break;
    }
    // Async launch receipts finish the parent tool, not the children.
    return lanes.length || final && typeof details?.asyncId === 'string' ? lanes : undefined;
}

export function createDesktopEventProjector(now = Date.now) {
    const lastUpdate = new Map();
    return event => {
        if (event.type === 'agent_start' || event.type === 'agent_end') lastUpdate.clear();
        if (event.type === 'tool_execution_end') lastUpdate.delete(event.toolCallId);
        if (event.type !== 'tool_execution_update') return desktopEvent(event);
        if (!isSubagent(event.toolName) || typeof event.toolCallId !== 'string') return undefined;
        const time = now(), last = lastUpdate.get(event.toolCallId);
        if (last !== undefined && time - last < 300) return undefined;
        const projected = desktopEvent(event);
        if (projected) lastUpdate.set(event.toolCallId, time);
        return projected;
    };
}

// Desktop previews never alter the authoritative messages sent to the model or
// saved in JSONL. Keep wire records bounded, including image-heavy history.
const liveHistory = new WeakMap();
const MAX_CACHED_LIVE_HISTORY_ENTRIES = 50_000;
const PREVIEW_PARTS = 128;
const ASSISTANT_TEXT_PREVIEW_CHARACTERS = 500_000;
const THINKING_PREVIEW_CHARACTERS = 24_000;
const STREAM_PREVIEW_CHARACTERS = 4 * 1024 * 1024;
const PENDING_TOOL_PREVIEW_BYTES = 4 * 1024 * 1024;
const PENDING_TOOL_PREVIEW_COUNT = 128;
const toolContentBytes = Symbol('toolContentBytes');

/** Harness-activity lines are drawn from their small, fixed-shape details (label, status, detail), never from model content. */
const activityDetails = (customType, details) => {
    if (customType !== 'harness-activity' || !details || typeof details !== 'object') return undefined;
    const json = JSON.stringify(details);
    return json.length <= 1024 ? JSON.parse(json) : undefined;
};
const clip = (value, limit) => typeof value === 'string' && value.length > limit ? value.slice(0, limit) + '\n[Desktop preview truncated; full content is retained in session history.]' : value;
const DIFF_PREVIEW_CHARACTERS = 16_000;
const DIFF_TRUNCATION_NOTICE = '\n[Diff truncated; full diff is retained in session history.]';
/** The unified diff an edit-style tool kept in its details, bounded for the wire and never cut inside a surrogate pair. */
function projectDiff(details, maxChars = DIFF_PREVIEW_CHARACTERS) {
    if (typeof details?.diff !== 'string' || details.diff.length === 0) return undefined;
    let diff = details.diff;
    if (diff.length > maxChars) {
        let limit = Math.max(0, maxChars - DIFF_TRUNCATION_NOTICE.length);
        const unit = limit > 0 ? diff.charCodeAt(limit - 1) : 0;
        if (limit > 0 && unit >= 0xD800 && unit <= 0xDBFF) limit--;
        diff = diff.slice(0, limit) + DIFF_TRUNCATION_NOTICE;
    }
    return { diff, ...(Number.isInteger(details.firstChangedLine) && details.firstChangedLine > 0 ? { firstChangedLine: details.firstChangedLine } : {}) };
}
const isDesktopHistoryEntry = entry => entry.type === 'message' || entry.type === 'custom_message' || entry.type === 'compaction';
function desktopEntryMessage(entry) {
    if (entry.type === 'message') return entry.message;
    if (entry.type === 'compaction') return { role: 'custom', customType: 'desktop-compaction', content: 'Context compacted. Earlier conversation remains available.', display: true, timestamp: entry.timestamp };
    const details = activityDetails(entry.customType, entry.details);
    return { role: 'custom', customType: entry.customType, content: entry.content, display: entry.display, timestamp: entry.timestamp, ...(details ? { details } : {}) };
}
export function desktopBranchMessages(entries) {
    const messages = [];
    for (const entry of entries) {
        if (isDesktopHistoryEntry(entry)) messages.push(desktopEntryMessage(entry));
    }
    return messages;
}
/** The latest /goal snapshot on a branch, so the desktop shows an unfinished goal before any runtime starts. */
export function desktopGoal(entries) {
    for (let index = entries.length - 1; index >= 0; index--) {
        const entry = entries[index];
        if (entry?.type !== 'custom' || entry.customType !== 'goal-state-v1' || !Array.isArray(entry.data?.criteria)) continue;
        if (!['active', 'paused', 'blocked'].includes(entry.data.status)) return null;
        return { id: String(entry.data.id ?? ''), status: entry.data.status, settled: entry.data.criteria.filter((criterion) => criterion?.status !== 'open').length, total: entry.data.criteria.length };
    }
    return null;
}
export function desktopMessage(message, budget = { remaining: 8 * 1024 * 1024 }) {
    if (!message || typeof message !== 'object') return message;
    const preview = {};
    for (const key of ['role', 'toolCallId', 'toolName', 'isError', 'errorMessage', 'stopReason', 'customType', 'display', 'timestamp', 'provider', 'model', 'usage']) {
        if (message[key] !== undefined) preview[key] = typeof message[key] === 'string' ? clip(message[key], 4000) : message[key];
    }
    const details = activityDetails(message.customType, message.details);
    if (details) preview.details = details;
    if (message.role === 'toolResult' && isSubagent(message.toolName)) {
        const lanes = projectLanes(message.details, true, message.isError);
        if (lanes) preview.lanes = lanes;
    }
    if (typeof message.content === 'string') preview.content = clip(message.content, 32_000);
    else {
    let remaining = Math.min(budget.remaining, 4 * 1024 * 1024);
    preview.content = [];
    for (const part of (message.content ?? []).slice(0, PREVIEW_PARTS)) {
        if (remaining < 300) break;
        let projected;
        if (part.type === 'image') {
            if (typeof part.data === 'string' && part.data.length + 200 <= remaining) {
                projected = { type: 'image', mimeType: part.mimeType, data: part.data };
            } else {
                projected = { type: 'text', text: '[Image retained in session history; omitted from this desktop preview.]' };
            }
        }
        else if (part.type === 'thinking') projected = { type: 'thinking', thinking: clip(part.thinking, THINKING_PREVIEW_CHARACTERS) };
        else if (part.type === 'toolCall') projected = { type: 'toolCall', id: part.id, name: part.name, arguments: desktopArguments(part.arguments, part.name) };
        else projected = { type: 'text', text: clip(part.text ?? '', message.role === 'toolResult' ? 16_000 : ASSISTANT_TEXT_PREVIEW_CHARACTERS) };
        let bytes = Buffer.byteLength(JSON.stringify(projected));
        if (bytes > remaining) {
            const field = projected.type === 'thinking' ? 'thinking' : 'text';
            projected = { type: field, [field]: clip(part[field] ?? JSON.stringify(projected), Math.max(0, Math.floor((remaining - 250) / 6))) };
            bytes = Buffer.byteLength(JSON.stringify(projected));
        }
        preview.content.push(projected); remaining -= bytes; budget.remaining -= bytes;
    }
    if (preview.content.length < (message.content ?? []).length) preview.content.push({ type: 'text', text: '[Additional content retained in session history.]' });
    }
    // The diff takes what the content left of the byte budget, so a large tool output cannot starve it, nor the reverse.
    if (message.role === 'toolResult' && budget.remaining >= 1024) {
        const room = budget.remaining - 512;
        let diff = projectDiff(message.details), bytes = diff ? Buffer.byteLength(diff.diff) : 0;
        // Shrink in proportion to the bytes over, keeping total UTF-16 length (including notice) within budget.
        for (let chars = diff ? Math.min(DIFF_PREVIEW_CHARACTERS, diff.diff.length) : 0, pass = 0; diff && bytes > room && chars > DIFF_TRUNCATION_NOTICE.length && pass < 5; pass++) {
            const target = Math.max(DIFF_TRUNCATION_NOTICE.length, Math.floor(chars * room / bytes));
            chars = target < chars ? target : chars - 1;
            diff = projectDiff(message.details, chars);
            bytes = Buffer.byteLength(diff.diff);
        }
        if (diff && bytes <= room) {
            Object.assign(preview, { diff: diff.diff, ...(diff.firstChangedLine && { firstChangedLine: diff.firstChangedLine }) });
            budget.remaining -= bytes;
        }
    }
    return preview;
}
export function desktopArguments(args, toolName) {
    if (!args || typeof args !== 'object') return {};
    const preview = {};
    for (const [key, value] of Object.entries(args).slice(0, 24)) {
        if (isSubagent(toolName) && (key === 'tasks' || key === 'chain') && Array.isArray(value)) {
            preview[key] = value.slice(0, MAX_LANES).map(step => ({
                agent: laneText(step?.agent), role: laneText(step?.role), task: typeof step?.task === 'string' ? step.task.slice(0, 400) : undefined,
            }));
            continue;
        }
        const text = typeof value === 'string' ? value : JSON.stringify(value);
        preview[key] = clip(text, 4000);
    }
    return preview;
}
function validateHistoryPage(limit, before) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 200 || before !== undefined && (!Number.isInteger(before) || before < 0)) throw Error('History needs a limit of 1–200 and a nonnegative before index.');
}
function historyPage(records, limit, before = records.length, toMessage) {
    const end = Math.min(before, records.length), lower = Math.max(0, end - limit), previews = [];
    let bytes = 0, start = end;
    for (let index = end - 1; index >= lower; index--) {
        const preview = desktopMessage(toMessage ? toMessage(records[index]) : records[index]), size = Buffer.byteLength(JSON.stringify(preview));
        if (previews.length && bytes + size > 8 * 1024 * 1024) break;
        previews.push(preview); bytes += size; start = index;
    }
    return { messages: previews.reverse(), before: start, hasMore: start > 0, total: records.length };
}
export function desktopHistory(messages, { limit = 80, before } = {}) {
    validateHistoryPage(limit, before);
    return historyPage(messages, limit, before);
}
function historyAnchor(scope, record) {
    return typeof record?.id === 'string' ? createHash('sha256').update(scope).update(record.id).digest('hex') : undefined;
}
export function desktopSessionHistory(manager, { limit = 80, before, anchor } = {}) {
    validateHistoryPage(limit, before);
    if (anchor !== undefined && (before === undefined || typeof anchor !== 'string' || !/^[a-f0-9]{64}$/.test(anchor))) throw Error('A history anchor requires a matching before index.');
    const header = manager.getHeader();
    let cache = liveHistory.get(manager);
    if (!cache || cache.header !== header) {
        cache = { header, scope: randomUUID(), projection: undefined };
        liveHistory.set(manager, cache);
    }
    const leaf = manager.getLeafEntry(), revision = manager.getEntriesRevision();
    let projection = cache.projection;
    if (!projection || projection.leaf !== leaf || projection.revision !== revision) {
        const branch = manager.getBranch();
        const records = branch.filter(isDesktopHistoryEntry);
        projection = { leaf, revision, records, goal: desktopGoal(branch) };
        cache.projection = records.length <= MAX_CACHED_LIVE_HISTORY_ENTRIES ? projection : undefined;
    }
    const { records, goal } = projection;
    // An append-only branch keeps its older prefix. A new session header or a
    // different entry at the boundary invalidates the renderer's cursor.
    if (anchor !== undefined && anchor !== historyAnchor(cache.scope, records[before])) return { reset: true };
    const page = historyPage(records, limit, before, desktopEntryMessage);
    return { ...page, anchor: page.hasMore ? historyAnchor(cache.scope, records[page.before]) : undefined, goal: before === undefined ? goal : undefined };
}
export function desktopEvent(event) {
    if (event.type === 'tool_execution_update') {
        if (!isSubagent(event.toolName) || typeof event.toolCallId !== 'string') return undefined;
        const lanes = projectLanes(event.partialResult?.details, false, false);
        return lanes ? { type: event.type, toolCallId: event.toolCallId, toolName: event.toolName, lanes } : undefined;
    }
    // Execution end already carries the provisional result. The final message
    // end can change it through extensions, so that event still goes out.
    if (event.type === 'message_start' && event.message?.role === 'toolResult') return undefined;
    // A run the core will try again is not over: the app must not show it as failed or done.
    if (event.type === 'agent_end') {
        if (event.willRetry === true)
            return { type: 'agent_end', willRetry: true, ...(typeof event.reason === 'string' && event.reason ? { reason: event.reason } : {}) };
        // The app shows how the turn ended. The transcript stays out; only an answer that failed says why.
        if (event.aborted === true) return { type: 'agent_end', aborted: true };
        const last = Array.isArray(event.messages) ? event.messages.findLast(message => message?.role === 'assistant') : undefined;
        return last?.stopReason === 'error'
            ? { type: 'agent_end', messages: [{ role: 'assistant', stopReason: 'error', errorMessage: clip(last.errorMessage ?? '', 4000) }] }
            : { type: 'agent_end' };
    }
    if (event.type === 'turn_end') return { type: 'turn_end' };
    if (event.type === 'message_start' || event.type === 'message_end') {
        // A provider's shared assistant partial can already contain updates
        // queued behind its start. The live desktop builds content from deltas,
        // and a message that has only started has no stop reason or error yet.
        const message = event.type === 'message_start' && event.message?.role === 'assistant'
            ? { ...event.message, content: [], stopReason: 'pending', errorMessage: undefined }
            : event.message;
        return { ...event, message: desktopMessage(message) };
    }
    if (event.type === 'tool_execution_start') return { ...event, args: desktopArguments(event.args, event.toolName) };
    if (event.type === 'tool_execution_end') {
        const budget = { remaining: PENDING_TOOL_PREVIEW_BYTES };
        const result = desktopMessage({ ...event.result, role: 'toolResult' }, budget);
        const lanes = isSubagent(event.toolName) ? projectLanes(event.result?.details, true, event.isError) : undefined;
        // The diff travels beside the result, once, not inside it.
        const { diff, firstChangedLine, ...slim } = result;
        const projected = { ...event, result: slim, ...(lanes && { lanes }), ...(diff !== undefined && { diff, ...(firstChangedLine && { firstChangedLine }) }) };
        // Reuse the byte count from projection. The observer receives this same
        // object after publication, and serialization leaves the symbol out.
        const bytes = typeof result.content === 'string' ? Buffer.byteLength(JSON.stringify(result.content))
            : PENDING_TOOL_PREVIEW_BYTES - budget.remaining;
        Object.defineProperty(projected, toolContentBytes, { value: bytes });
        return projected;
    }
    return event;
}

/** Desktop stdout previews that may not have reached the transcript yet. */
export function createDesktopStreamingPreview() {
    let active = null;
    let startedUser = null;
    let remaining = STREAM_PREVIEW_CHARACTERS;
    const pendingTools = new Map();
    let pendingToolBytes = 0;
    const forgetTool = id => {
        const record = pendingTools.get(id);
        if (!record) return;
        pendingTools.delete(id);
        pendingToolBytes -= record.bytes;
    };
    const reset = () => {
        active = null;
        startedUser = null;
        pendingTools.clear();
        pendingToolBytes = 0;
    };
    return {
        get userMessage() { return startedUser; },
        get toolMessages() { return Array.from(pendingTools.values(), record => record.message); },
        observe(event) {
            if (event.type === 'agent_start' || event.type === 'agent_end') {
                reset();
                return;
            }
            const role = event.message?.role;
            if (event.type === 'tool_execution_end' && typeof event.toolCallId === 'string' && event[toolContentBytes] !== undefined) {
                const toolCallId = clip(event.toolCallId, 4000);
                const toolName = clip(typeof event.toolName === 'string' ? event.toolName : '', 4000);
                // Include JSON escapes, array separators, and the truncation marker.
                const overhead = 512 + 6 * (toolCallId.length + toolName.length);
                let content = event.result.content;
                let diff = event.diff !== undefined ? { diff: event.diff, ...(event.firstChangedLine && { firstChangedLine: event.firstChangedLine }) } : undefined;
                let bytes = overhead + event[toolContentBytes];
                if (bytes > PENDING_TOOL_PREVIEW_BYTES) {
                    content = [{ type: 'text', text: '[Tool output exceeds the live history preview budget.]' }];
                    diff = undefined;
                    bytes = overhead + 128;
                }
                forgetTool(toolCallId);
                while (pendingTools.size >= PENDING_TOOL_PREVIEW_COUNT || pendingToolBytes + bytes > PENDING_TOOL_PREVIEW_BYTES) {
                    forgetTool(pendingTools.keys().next().value);
                }
                const message = { role: 'toolResult', toolCallId, toolName, isError: Boolean(event.isError), timestamp: Date.now(), content, ...(event.lanes && { lanes: event.lanes }), ...diff };
                pendingTools.set(toolCallId, { message, bytes });
                pendingToolBytes += bytes;
                return;
            }
            if (event.type === 'message_end' && role === 'toolResult') {
                forgetTool(event.message.toolCallId);
                return;
            }
            if (role === 'user') {
                // A user start can be published while message_end hooks still
                // delay the transcript append. History must cover that frame.
                if (event.type === 'message_start') startedUser = event.message;
                else if (event.type === 'message_end') startedUser = null;
                return;
            }
            if (event.type === 'message_start' && role === 'assistant') {
                const { timestamp, provider, model } = event.message;
                active = { role: 'assistant', content: [], timestamp, provider, model, stopReason: 'pending' };
                remaining = STREAM_PREVIEW_CHARACTERS;
                return;
            }
            if (event.type === 'message_end' && role === 'assistant') {
                active = null;
                return;
            }
            if (!active || event.type !== 'message_update') return;
            const update = event.assistantMessageEvent;
            const type = update?.type === 'text_delta' ? 'text' : update?.type === 'thinking_delta' ? 'thinking' : undefined;
            const index = update?.contentIndex;
            if (!type || typeof update.delta !== 'string' || !Number.isInteger(index) || index < 0 || index >= PREVIEW_PARTS) return;
            const part = active.content[index] ?? { type, [type]: '' };
            if (part.type !== type) return;
            const limit = type === 'text' ? ASSISTANT_TEXT_PREVIEW_CHARACTERS : THINKING_PREVIEW_CHARACTERS;
            const available = Math.min(remaining, limit - part[type].length);
            if (available <= 0) return;
            const addition = update.delta.slice(0, available);
            part[type] += addition;
            active.content[index] = part;
            remaining -= addition.length;
        },
        snapshot() {
            if (!active) return null;
            // Keep contentIndex stable for later deltas when an earlier block
            // (such as a tool call) does not have an accumulated text preview.
            const content = Array.from(active.content, part => part ?? { type: 'thinking', thinking: '' });
            return desktopMessage({ ...active, content });
        },
        reset,
    };
}
