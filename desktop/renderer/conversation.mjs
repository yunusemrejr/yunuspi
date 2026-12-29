import { listArg, squeeze, toolFiles, toolKind } from '../../core/coding-agent/src/modes/rpc/desktop-tool-line.js';
export { shortPath, toolKind, toolLine } from '../../core/coding-agent/src/modes/rpc/desktop-tool-line.js';

export const messageText = message => typeof message?.content === 'string' ? message.content : (message?.content ?? []).filter(c => c?.type === 'text').map(c => c.text).join('\n');
export const imageParts = message => Array.isArray(message?.content) ? message.content.filter(c => c?.type === 'image' && typeof c.data === 'string' && /^image\/(png|jpeg|webp|gif)$/.test(c.mimeType)) : [];
export const sameNotice = (a, b) => a.replace(/\d+(?:\.\d+)?/g, '#') === b.replace(/\d+(?:\.\d+)?/g, '#');
const key = () => globalThis.crypto.randomUUID();

const KIND_ICON = { command: 'terminal', read: 'file', edit: 'code', agent: 'people', plan: 'target', memory: 'memory', web: 'compass', search: 'search', other: 'tune' };
export const toolIcon = name => KIND_ICON[toolKind(name)];
export const kindIcon = kind => KIND_ICON[kind] ?? KIND_ICON.other;

const OSC = /\x1b\][^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c|$|(?=\x1b))/g;
const STRING_COMMAND = /\x1b[PX^_][\s\S]*?(?:\x1b\\|\x9c|$)/g;
const CSI = /(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]/g;
const ESCAPE = /\x1b(?:[()*+][0-9A-Za-z]|[0-~])/g;
/**
 * Plain text out of terminal output: operating-system commands (titles, OSC 8 hyperlinks, which keep
 * their visible label), device and application strings, CSI colour and cursor codes, charset switches
 * and carriage returns. Printable Unicode, tabs and newlines pass through.
 */
export function stripTerminalSequences(value) {
  const text = String(value ?? '');
  if (!/[\x1b\x9b\x9c\r]/.test(text)) return text;
  return text.replace(OSC, '').replace(STRING_COMMAND, '').replace(CSI, '').replace(ESCAPE, '').replace(/\r\n?/g, match => match === '\r\n' ? '\n' : '');
}

/** The line of a failed call's output that says what went wrong: the first that names a failure, else the first line. */
export function toolTrouble(tool) {
  if (tool?.status !== 'error') return '';
  const lines = stripTerminalSequences(tool.output).split('\n').map(line => line.trim()).filter(Boolean);
  const telling = lines.find(line => /error|fail|not found|no such|denied|refused|cannot|unable|invalid|exit code|timed out|not ok|✖/i.test(line)) ?? lines[0] ?? '';
  return squeeze(telling.replace(/^(?:\W*RETRYABLE\W*|error:\s*|[✖✗×]\s*)/i, ''), 180);
}

const MAX_DIFF = 16_000, DIFF_NOTICE = '\n[Diff truncated; full diff is retained in session history.]';
/** A diff as the transcript keeps it: bounded, and still ending on the truncation notice the wire put there. */
const boundDiff = diff => typeof diff !== 'string' ? undefined : diff.length <= MAX_DIFF ? diff
  : diff.endsWith(DIFF_NOTICE) ? diff.slice(0, MAX_DIFF - DIFF_NOTICE.length) + DIFF_NOTICE : diff.slice(0, MAX_DIFF);
const carryDiff = (tool, source) => {
  const diff = boundDiff(source?.diff);
  if (!diff) return;
  tool.diff = diff;
  if (Number.isInteger(source.firstChangedLine) && source.firstChangedLine > 0) tool.firstChangedLine = source.firstChangedLine;
};

/**
 * An edit tool's diff as rows to draw, with the totals over the whole text even when the rows are capped.
 * Reads the numbered `+ 12 text` form the edit tools write and the standard unified form.
 * Row kinds: add, del, ctx, gap and meta. Returns null when there is nothing to draw.
 */
export function parseToolDiff(diffText, maxRows = 400) {
  if (typeof diffText !== 'string' || !diffText) return null;
  const lines = stripTerminalSequences(diffText).split('\n');
  // Prefer unified diff whenever unified headers/hunks are present so numeric content lines are never parsed as line numbers.
  const hasUnifiedHeaders = lines.some(line => /^@@\s+-\d+/.test(line))
    || (lines.some(line => /^---\s+/.test(line)) && lines.some(line => /^\+\+\+\s+/.test(line)));
  const changed = lines.filter(line => /^[+-]/.test(line) && !/^(?:\+\+\+|---)(?:\s|$)/.test(line));
  const numbered = !hasUnifiedHeaders && changed.length > 0 && /^[+-]\s*\d+(?: |$)/.test(changed[0]);
  const rows = []; let added = 0, removed = 0, total = 0, drawn = false;
  const push = (kind, line, text) => { total++; if (rows.length < maxRows) rows.push({ kind, line, text }); if (kind !== 'meta') drawn = true; };
  for (const raw of lines) {
    let match;
    if (!raw) continue;
    if (/^\[Diff truncated/.test(raw)) push('meta', '', raw);
    else if (numbered) {
      if ((match = /^\+(\s*\d*)\s?(.*)$/.exec(raw))) { added++; push('add', match[1].trim(), match[2]); }
      else if ((match = /^-(\s*\d*)\s?(.*)$/.exec(raw))) { removed++; push('del', match[1].trim(), match[2]); }
      else if (/^\s+\.\.\.\s*$/.test(raw)) push('gap', '', '…');
      else if ((match = /^\s+(\d+)\s?(.*)$/.exec(raw))) push('ctx', match[1], match[2]);
    } else if (raw.startsWith('@@') || /^(?:\+\+\+|---)(?:\s|$)/.test(raw) || raw.startsWith('\\')) push('meta', '', raw);
    else if (raw[0] === '+') { added++; push('add', '', raw.slice(1)); }
    else if (raw[0] === '-') { removed++; push('del', '', raw.slice(1)); }
    else if (raw[0] === ' ') push('ctx', '', raw.slice(1));
  }
  return drawn ? { added, removed, rows, truncated: total > maxRows } : null;
}

/** The files a session changed, oldest first, with how many edits each took. A failed edit changed nothing. */
export function filesChanged(messages) {
  const files = new Map();
  for (const tool of messages) if (tool.kind === 'tool' && tool.status === 'done' && toolKind(tool.name) === 'edit') for (const file of toolFiles(tool)) files.set(file, (files.get(file) ?? 0) + 1);
  return [...files].map(([path, edits]) => ({ path, edits }));
}

const MAX_REASON = 48;

/** A provider's error text cut to the few words that say why: `429 Too Many Requests: slow down…` -> `rate limit`. */
/** The last answer failed and is being, or was, tried again: the app shows it as recovered, not as the final error. */
function markRetried(state) {
  const previous = state.messages.findLast((entry) => entry.kind !== 'notice' && entry.kind !== 'activity');
  if (previous?.kind === 'assistant' && previous.error && !previous.retried) { previous.retried = true; previous.revision++; }
}

export function shortReason(text) {
  const raw = stripTerminalSequences(text).replace(/\s+/g, ' ').trim();
  if (!raw) return '';
  if (/\b429\b|rate.?limit|too many requests|quota/i.test(raw)) return 'rate limit';
  if (/overload|\b529\b|capacity/i.test(raw)) return 'provider overloaded';
  if (/timed? ?out|timeout|ETIMEDOUT/i.test(raw)) return 'timed out';
  if (/ECONN|ENOTFOUND|network|socket|fetch failed|connection|^terminated$/i.test(raw)) return 'connection lost';
  if (/\b5\d\d\b|server error|bad gateway|unavailable/i.test(raw)) return 'provider error';
  const first = raw.split(/[.:;]\s/)[0].replace(/^(error|request failed)\W*/i, '');
  return first.length > MAX_REASON ? `${first.slice(0, MAX_REASON - 1).trimEnd()}…` : first;
}

/** A span of time as people say it: `8 s`, `2m 14s`, `1h 05m`. Nothing under one second, or for a span that was not measured. */
export function duration(ms) {
  if (!Number.isFinite(ms) || ms < 1000) return '';
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds} s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, '0')}s`;
  return `${Math.floor(seconds / 3600)}h ${String(Math.floor((seconds % 3600) / 60)).padStart(2, '0')}m`;
}

/** How long ago something happened, in the shortest words: `now`, `5 min ago`, `3 h ago`, `2 d ago`, then the date. */
export function since(at, now = Date.now()) {
  if (!Number.isFinite(at)) return '';
  const seconds = Math.max(0, (now - at) / 1000);
  if (seconds < 60) return 'now';
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)} h ago`;
  if (seconds < 7 * 86400) return `${Math.floor(seconds / 86400)} d ago`;
  return new Date(at).toLocaleDateString('en', { month: 'short', day: 'numeric' });
}

const count = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
export function toolLanes(tool) {
  if (toolKind(tool.name) !== 'agent' || tool.args?.action) return [];
  const args = tool.args ?? {}, parallel = listArg(args.tasks), chain = listArg(args.chain);
  const entries = parallel.length ? parallel : chain.length ? chain : [args];
  const requested = entries.slice(0, 12).flatMap((step, index) => {
    const role = typeof (step?.role ?? args.role) === 'string' ? (step?.role ?? args.role).trim() : '';
    const agent = typeof step?.agent === 'string' ? step.agent.trim() : '';
    const task = typeof (step?.task ?? args.commonTask) === 'string' ? (step?.task ?? args.commonTask).trim().slice(0, 4000) : '';
    if (!agent && !(task && tool.name === 'subagent')) return [];
    const state = tool.status === 'error' ? 'error' : tool.lanes?.length === 0 ? 'queued' : tool.status === 'done' ? 'done'
      : tool.startedAt && (!chain.length || index === 0) ? 'running' : 'queued';
    return [{ index, agent: (agent || role || 'Subagent').slice(0, 120), ...(role && { role: role.slice(0, 120) }), state, steps: 0, task }];
  });
  if (!tool.lanes?.length) return requested;
  const byIndex = new Map(requested.map(lane => [lane.index, lane]));
  for (const lane of tool.lanes) byIndex.set(lane.index, { ...byIndex.get(lane.index), ...lane });
  return [...byIndex.values()].sort((a, b) => a.index - b.index).slice(0, 12);
}
/** What a block of work came to: how many steps of each kind, how it ended and how long it took. */
export function workSummary(steps, live = false) {
  const tools = steps.filter(step => step.kind === 'tool'), counts = {}, files = { read: new Set(), edit: new Set() };
  for (const tool of tools) {
    const kind = toolKind(tool.name);
    // A command that failed still ran; an edit or a read that failed changed or showed nothing.
    if (files[kind] && tool.status === 'error') continue;
    counts[kind] = (counts[kind] ?? 0) + 1;
    if (files[kind]) for (const file of toolFiles(tool)) files[kind].add(file);
  }
  const parts = [];
  if (counts.command) parts.push({ kind: 'command', text: `ran ${count(counts.command, 'command')}` });
  if (counts.edit) parts.push({ kind: 'edit', text: `edited ${count(files.edit.size || counts.edit, 'file')}` });
  if (counts.read) parts.push({ kind: 'read', text: `read ${count(files.read.size || counts.read, 'file')}` });
  if (counts.search) parts.push({ kind: 'search', text: count(counts.search, 'search', 'searches') });
  if (counts.web) parts.push({ kind: 'web', text: count(counts.web, 'web step') });
  if (counts.agent) parts.push({ kind: 'agent', text: count(counts.agent, 'subagent run') });
  const other = (counts.plan ?? 0) + (counts.memory ?? 0) + (counts.other ?? 0);
  if (other) parts.push({ kind: 'other', text: count(other, parts.length ? 'other step' : 'step') });
  const times = steps.flatMap(step => [step.startedAt, step.at]).filter(Number.isFinite);
  const last = tools.at(-1), failed = tools.filter(tool => tool.status === 'error').length;
  // A turn that is over cannot still be running a tool: that call was cut off.
  const state = live ? 'live' : tools.some(tool => tool.status === 'running') ? 'stopped' : last?.status === 'error' ? 'failed' : 'done';
  const agents = new Map();
  for (const tool of tools) for (const { agent, role } of toolLanes(tool)) {
    const key = agent.toLowerCase();
    if (!agents.has(key)) agents.set(key, { agent, role });
  }
  return { tools: tools.length, failed, state, phrase: parts.map(part => part.text).join(', '), parts, ms: times.length > 1 ? Math.max(...times) - Math.min(...times) : undefined, last,
    agents: [...agents.values()].slice(0, 4), moreAgents: Math.max(0, agents.size - 4) };
}

/**
 * Folds what the agent did between two things the user reads into one block: its tool calls, the
 * harness lines and the short lines the model wrote on the way. What the model wrote last, after its
 * last tool, is the answer and stays outside. While the turn runs (`busy`) nothing is the answer yet.
 * A stretch without a tool call is plain conversation and is left as it is, and a block of one or two
 * calls is `bare`: its rows need no header to sum them up.
 */
export function workBlocks(messages, busy = false) {
  const items = []; let steps = [];
  const flush = live => {
    if (!steps.length) return;
    const tools = steps.filter(step => step.kind === 'tool').length, last = steps.at(-1);
    const answer = tools && !live && last.kind === 'assistant' && (messageText(last) || imageParts(last).length) ? steps.pop() : null;
    if (tools) items.push({ kind: 'work', key: `work:${steps[0].key}`, steps, live, bare: tools < 3 });
    else items.push(...steps);
    if (answer) items.push(answer);
    steps = [];
  };
  for (const message of messages) {
    if (message.kind === 'tool' || message.kind === 'assistant' || message.kind === 'activity') steps.push(message);
    else { flush(false); items.push(message); }
  }
  flush(busy);
  return items;
}

/**
 * Where the transcript starts when only its last `limit` messages are drawn: never inside a turn. A turn of a hundred
 * steps is several hundred messages, but its blocks draw only a few of them, and cut in half it would lose the message
 * that asked for it and count and time only the steps left. With `hasMore`, what stands before the first loaded user
 * message is the end of a turn whose start is not loaded yet.
 */
export function firstShown(messages, limit, hasMore = false) {
  const firstTurn = messages.findIndex(message => message.kind === 'user');
  if (firstTurn < 0) return 0;
  let index = Math.max(0, messages.length - limit);
  while (index > firstTurn && messages[index].kind !== 'user') index--;
  return index > firstTurn ? index : hasMore ? firstTurn : 0;
}

/**
 * The harness writes goal turns as user messages: the kickoff carries the whole brief and each
 * continuation is synthetic. Read them back so the transcript shows a goal card and a
 * "continuing" row instead of a wall of text the user never typed (goal-state.ts formats).
 */
export function goalMessage(text) {
  const value = String(text ?? '');
  const continuation = /^\[goal (\w+), continuation (\d+)\/(\d+)\] ([^\n]*)/.exec(value);
  if (continuation) {
    const open = /^The goal is not finished: (\d+) criteria/.exec(continuation[4]);
    return { type: 'continuation', id: continuation[1], step: Number(continuation[2]), limit: Number(continuation[3]), open: open ? Number(open[1]) : 0 };
  }
  const kickoff = /^\[goal-tracked (\w+)\] Goal: ([\s\S]*?)\n\nAcceptance criteria[^\n]*\n((?:- [^\n]*\n?)+)/.exec(value);
  if (!kickoff) return null;
  const body = kickoff[2];
  const literal = /The user wrote: «([\s\S]*?)»/.exec(body)?.[1] ?? /^Assignment: ([^\n]+)/.exec(body)?.[1];
  const order = /Boosts (?:in force|added to this goal)(?:, in the order written)? — (.+?) —/.exec(body)?.[1] ?? /^(\w+) boost in force/.exec(body)?.[1];
  const criteria = kickoff[3].split('\n').map(line => /^- (\w+): (.*)$/.exec(line)).filter(Boolean).map(([, id, text]) => ({ id, text }));
  const note = /\n\nThe user's note on resuming: ([^\n]+)/.exec(value)?.[1];
  return { type: 'kickoff', id: kickoff[1], words: (literal ?? body.split('\n\n')[0]).trim(), boosts: order ? order.split(/\s*(?:→|\+)\s*/).filter(Boolean) : [], criteria, ...(note ? { note } : {}) };
}

/** Consecutive harness lines (JEV, effort, skills, guardian) share one compact row. */
function appendActivity(state, message) {
  const details = message.details && typeof message.details === 'object' ? message.details : {};
  // Lines carry their reading in details; the content string is only a fallback for lines without any.
  const fallback = message.details ? '' : typeof message.content === 'string' ? message.content : '';
  const item = { label: String(details.label ?? 'Harness').slice(0, 60), detail: String(details.detail ?? fallback).slice(0, 240), status: details.status === 'error' ? 'error' : details.status === 'skip' ? 'skip' : 'ok' };
  const last = state.messages.at(-1);
  if (last?.kind === 'activity' && last.items.length < 40) { last.items.push(item); last.revision++; return last; }
  const entry = { key: key(), kind: 'activity', items: [item], revision: 0 };
  state.messages.push(entry);
  return entry;
}
export function createConversation(messages = [], streamingMessage) {
  const state = { messages: [], toolByCall: new Map(), pendingInputs: new Map(), streaming: null, busy: false, error: '', stats: null };
  for (const message of messages) appendMessage(state, message);
  if (streamingMessage?.role === 'assistant') state.streaming = appendMessage(state, streamingMessage);
  return state;
}
export function stagePendingInput(state, input) {
  state.pendingInputs.set(input.key, input);
  state.messages.push(input);
}
export function settlePendingInput(state, id, disposition) {
  const input = state.pendingInputs.get(id);
  if (!input) return undefined;
  state.pendingInputs.delete(id);
  input.optimistic = false;
  input.revision++;
  if (disposition === 'failed') input.failed = true;
  // A steer can be delivered before an earlier submitted follow-up. Move the
  // same bubble to the position of its authoritative event in the transcript.
  if (disposition === 'delivered' && state.messages.at(-1) !== input) {
    const index = state.messages.indexOf(input);
    if (index >= 0) state.messages.splice(index, 1);
    state.messages.push(input);
  }
  return input;
}
export function prependConversation(state, messages) {
  const earlier = createConversation(messages), merged = new Set();
  for (let index = 0; index < earlier.messages.length; index++) {
    const tool = earlier.messages[index];
    if (tool.kind !== 'tool') continue;
    const existing = state.toolByCall.get(tool.callId);
    if (!existing) { state.toolByCall.set(tool.callId, tool); continue; }
    existing.name = tool.name || existing.name;
    existing.args = Object.keys(tool.args || {}).length ? tool.args : existing.args;
    if (existing.status === 'running' && tool.status !== 'running') { existing.status = tool.status; existing.output = tool.output; existing.images = tool.images; }
    if (existing.diff === undefined) carryDiff(existing, tool);
    if (tool.lanes && (!existing.lanes || existing.status !== 'running')) existing.lanes = tool.lanes;
    existing.revision++; earlier.messages[index] = existing; merged.add(tool.callId);
  }
  state.messages = [...earlier.messages, ...state.messages.filter(m => m.kind !== 'tool' || !merged.has(m.callId))];
  return state;
}
export function recentTools(state, limit = 80) {
  const count = Math.min(limit, state.toolByCall.size), tools = [];
  for (let index = state.messages.length - 1; index >= 0 && tools.length < count; index--) {
    const message = state.messages[index];
    if (message.kind === 'tool') tools.push(message);
  }
  return tools;
}
function ensureTool(state, id, name = 'tool', args = {}) {
  let tool = state.toolByCall.get(id);
  if (!tool) {
    tool = { key: key(), kind: 'tool', callId: id, name, args, status: 'running', output: '', images: [], revision: 0 };
    state.toolByCall.set(id, tool);
    state.messages.push(tool);
  }
  return tool;
}
function applyUserGoal(state, entry, message) {
  const goal = goalMessage(messageText(message));
  if (goal?.type === 'kickoff') { state.goals ??= new Set(); if (state.goals.has(goal.id)) goal.resumed = true; state.goals.add(goal.id); }
  if (goal) entry.goal = goal;
}
function appendMessage(state, message) {
  if (!message) return;
  if (message.role === 'toolResult') {
    const tool = ensureTool(state, message.toolCallId, message.toolName);
    if (Array.isArray(message.lanes)) tool.lanes = message.lanes;
    tool.status = message.isError ? 'error' : 'done'; tool.output = messageText(message).slice(0, 16000); tool.images = imageParts(message); tool.revision++;
    carryDiff(tool, message);
    if (Number.isFinite(message.timestamp)) tool.at ??= message.timestamp;
    return;
  }
  if (message.role === 'assistant' || message.role === 'user') {
    const entry = { key: key(), kind: message.role, content: structuredClone(message.content ?? []), revision: 0 };
    // An answer that follows a failed one without a user message between them is its retry: the failure was recovered.
    if (message.role === 'assistant') markRetried(state);
    if (Number.isFinite(message.timestamp)) entry.at = message.timestamp;
    if (message.role === 'assistant') entry.error = message.errorMessage || '';
    else applyUserGoal(state, entry, message);
    state.messages.push(entry);
    if (Array.isArray(message.content)) for (const part of message.content) if (part?.type === 'toolCall') ensureTool(state, part.id, part.name, part.arguments);
    return entry;
  }
  if (message.role === 'custom' && message.customType === 'harness-activity') return appendActivity(state, message);
  if (message.role === 'custom' && message.display !== false) state.messages.push({ key: key(), kind: 'note', content: message.content, revision: 0 });
}
export function applyAgentEvent(state, event) {
  switch (event.type) {
    case 'agent_start': Object.assign(state, { busy: true, error: '', turnStarted: Date.now(), ended: undefined, resuming: false, phase: null, retry: null }); break;
    case 'agent_end': {
      // The core will try the failed answer again: the turn goes on, and the retry event names the wait.
      if (event.willRetry === true && !event.aborted) {
        Object.assign(state, { busy: true, streaming: null, phase: null, ended: undefined, error: '' });
        break;
      }
      // How the turn ended, read from the event itself: the user stopped it, its last answer was an error, or it finished.
      const last = Array.isArray(event.messages) ? event.messages.findLast(message => message?.role === 'assistant') : undefined;
      const failed = !event.aborted && last?.stopReason === 'error';
      if (failed && last.errorMessage) state.error = last.errorMessage;
      Object.assign(state, { busy: false, streaming: null, phase: null, retry: null, turnEnded: Date.now(), ended: event.aborted ? 'stopped' : failed ? 'failed' : 'done' });
      break;
    }
    case 'message_start': {
      if (event.message?.role === 'user') {
        const pending = settlePendingInput(state, event.desktopInputId, 'delivered');
        if (pending) {
          if (Number.isFinite(event.message.timestamp)) pending.at = event.message.timestamp;
          applyUserGoal(state, pending, event.message);
          break;
        }
      }
      const message = appendMessage(state, event.message);
      if (event.message?.role === 'assistant' && message) state.streaming = message;
      break;
    }
    case 'message_update': {
      const delta = event.assistantMessageEvent;
      if (!delta) break;
      const message = state.streaming ??= appendMessage(state, { role: 'assistant', content: [], timestamp: Date.now() });
      if (delta.type === 'text_delta' || delta.type === 'thinking_delta') {
        const type = delta.type === 'text_delta' ? 'text' : 'thinking';
        if (!Array.isArray(message.content)) message.content = [];
        const index = Number.isInteger(delta.contentIndex) && delta.contentIndex >= 0 && delta.contentIndex < 256 ? delta.contentIndex : 0;
        const existing = message.content[index];
        const part = existing?.type === type ? existing : { type, [type]: '' };
        part[type] = ((part[type] ?? '') + (delta.delta ?? '')).slice(0, 500_000);
        message.content[index] = part; message.revision++;
        state.phase = type === 'text' ? 'writing' : 'thinking';
      }
      break;
    }
    case 'message_end': {
      if (event.message?.role === 'assistant') {
        state.phase = null;
        const message = state.streaming;
        if (message) { message.content = structuredClone(event.message.content); message.error = event.message.errorMessage || ''; message.revision++; }
        else appendMessage(state, event.message);
        if (event.message.errorMessage) state.error = event.message.errorMessage;
        state.streaming = null;
      }
      if (event.message?.role === 'toolResult') appendMessage(state, event.message);
      break;
    }
    case 'tool_execution_start': {
      const tool = ensureTool(state, event.toolCallId, event.toolName, event.args);
      tool.name = event.toolName; tool.args = event.args; tool.startedAt = Date.now(); tool.revision++;
      break;
    }
    case 'tool_execution_update': {
      if (toolKind(event.toolName) !== 'agent' || !Array.isArray(event.lanes)) break;
      const tool = ensureTool(state, event.toolCallId, event.toolName);
      if (tool.status === 'running') { tool.lanes = event.lanes; tool.revision++; }
      break;
    }
    case 'tool_execution_end': {
      const tool = ensureTool(state, event.toolCallId, event.toolName);
      if (Array.isArray(event.lanes)) tool.lanes = event.lanes;
      else if (tool.lanes) tool.lanes = tool.lanes.map(lane => ['queued', 'running'].includes(lane.state) ? { ...lane, state: event.isError ? 'error' : 'done' } : lane);
      tool.status = event.isError ? 'error' : 'done'; tool.output = messageText(event.result).slice(0, 16000); tool.images = imageParts(event.result); tool.revision++;
      carryDiff(tool, event);
      tool.at = Date.now();
      break;
    }
    // Extension notices (goal set, continuing, achieved, cost and effort notes) stay in the transcript.
    case 'notice': {
      const text = String(event.text ?? '').slice(0, 4000), last = state.messages.at(-1);
      // "Goal g…: continuing (n)" repeats the continuation row the goal's own message draws right after it.
      if (!text || /^Goal \w+: continuing \(\d+\) — /.test(text)) break;
      const tone = event.tone === 'error' || event.tone === 'warning' ? event.tone : 'info';
      if (last?.kind === 'notice' && last.tone === tone && sameNotice(last.text, text)) { last.text = text; last.count = (last.count ?? 1) + 1; last.revision++; break; }
      state.messages.push({ key: key(), kind: 'notice', text, tone, revision: 0 });
      break;
    }
    // A model change the person did not make through the picker (a fallback, a restore) names both models in the transcript.
    case 'entry_appended': {
      const entry = event.entry, previous = state.model;
      if (entry?.type !== 'model_change' || typeof entry.modelId !== 'string' || typeof entry.provider !== 'string') break;
      if (previous && previous.id === entry.modelId && previous.provider === entry.provider) break;
      state.model = { provider: entry.provider, id: entry.modelId, name: entry.modelId };
      if (previous) applyAgentEvent(state, { type: 'notice', tone: 'info', text: `Model changed from ${previous.name || previous.id} to ${entry.modelId}.` });
      break;
    }
    case 'thinking_level_changed': if (typeof event.level === 'string') state.thinkingLevel = event.level; break;
    case 'auto_compaction_start': state.compacting = true; break;
    case 'auto_compaction_end': state.compacting = false; break;
    case 'auto_retry_start': {
      markRetried(state);
      const from = Date.now(), delay = Number.isFinite(event.delayMs) ? Math.min(Math.max(event.delayMs, 0), 3_600_000) : 0;
      state.retry = { attempt: Number.isInteger(event.attempt) ? event.attempt : 1, maxAttempts: Number.isInteger(event.maxAttempts) ? event.maxAttempts : event.attempt ?? 1, from, until: from + delay,
        // The core words the reason itself ("Cerebras refused: payment required (402)"); older events carry only the error.
        reason: typeof event.reason === 'string' && event.reason.trim() ? event.reason.replace(/\s+/g, ' ').trim().slice(0, 140) : event.rateLimited ? 'rate limit' : shortReason(event.errorMessage) };
      state.busy = true;
      break;
    }
    case 'auto_retry_end': {
      state.retry = null;
      // Retries ran out, so no further turn will end this one.
      if (event.success === false && state.busy) Object.assign(state, { busy: false, streaming: null, phase: null, turnEnded: Date.now(), ended: 'failed', error: String(event.finalError || state.error || '') });
      break;
    }
    // The run has settled; a turn held open for a retry that never came ends here.
    case 'agent_settled': if (state.busy) Object.assign(state, { busy: false, streaming: null, phase: null, retry: null, turnEnded: Date.now(), ended: state.ended ?? 'done' }); break;
  }
  return state;
}
