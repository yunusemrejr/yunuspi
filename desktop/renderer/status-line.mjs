import { duration, shortReason } from './conversation.mjs';

// The dock's one status line. Each state is read off a real event the renderer already folded into the
// conversation (see applyAgentEvent) or off the stored turn record; nothing here guesses.
const runningTools = (state, limit = 40) => {
  const found = [];
  const { messages } = state;
  for (let index = messages.length - 1; index >= 0 && found.length < limit && index >= messages.length - 400; index--) {
    const message = messages[index];
    if (message.kind === 'tool' && message.status === 'running' && Number.isFinite(message.startedAt)) found.push(message);
  }
  return found;
};

const toolWord = name => String(name ?? 'tool').replace(/[_-]+/g, ' ').trim().slice(0, 28) || 'tool';

/**
 * What the dock should say now. `kind` picks the mark and the words; `since` is where the live counter starts
 * (a turn, a tool); `until` is where a countdown ends. Both are timestamps, so the ticker only formats them.
 */
export function describeTurn({ state, session, busy = false, opening = false, waiting = false, goalPaused = false, now = Date.now() }) {
  const turn = Number.isFinite(state?.turnStarted) ? state.turnStarted : undefined;
  if (waiting) return { kind: 'waiting', text: 'Waiting for you' };
  if (state?.compacting) return { kind: 'compacting', text: 'Making room in context', since: state.compactionStarted };
  if (busy) {
    const retry = state?.retry;
    if (retry) {
      const detail = [`attempt ${retry.attempt} of ${retry.maxAttempts}`, retry.reason].filter(Boolean).join(', ');
      return { kind: 'retrying', text: 'Retrying', until: retry.until, from: retry.from, detail };
    }
    const tools = state ? runningTools(state) : [];
    if (tools.length) {
      const first = tools[tools.length - 1];
      return { kind: 'tool', text: tools.length === 1 ? `Running ${toolWord(first.name)}` : `Running ${tools.length} tools`, since: Math.min(...tools.map(tool => tool.startedAt)) };
    }
    if (state?.phase === 'thinking') return { kind: 'thinking', text: 'Thinking', since: turn };
    if (state?.phase === 'writing') return { kind: 'writing', text: 'Writing', since: turn };
    return { kind: 'working', text: state?.resuming ? 'Resuming' : 'Working', since: turn };
  }
  if (state?.resuming || opening && session?.turnState) return { kind: 'resuming', text: 'Resuming' };
  if (opening) return null;
  if (session?.turnState === 'interrupted') {
    const reason = session.turnReason;
    const detail = reason === 'failed' ? session.turnNote ?? state?.error : undefined;
    if (reason === 'stopped') return { kind: 'stopped', text: 'Stopped', action: true };
    if (reason === 'failed') return { kind: 'failed', text: 'Failed', detail: shortReason(detail), action: true };
    return { kind: 'interrupted', text: 'Interrupted', action: true };
  }
  if (goalPaused) return { kind: 'paused', text: 'Paused' };
  if (state?.ended === 'failed') return { kind: 'failed', text: 'Failed', detail: shortReason(state.error) };
  if (state?.ended === 'stopped') return { kind: 'stopped', text: 'Stopped' };
  if (state?.ended === 'done') return { kind: 'done', text: 'Done', took: state.turnEnded - state.turnStarted };
  return null;
}

/** The counter beside the words, from the same description: `8 s` of a countdown, or the time spent so far. */
export function counterText(line, now = Date.now()) {
  if (!line) return '';
  if (line.kind === 'retrying') {
    const left = Math.max(0, Math.ceil((line.until - now) / 1000));
    return left > 0 ? `in ${left} s` : 'now';
  }
  if (line.since !== undefined) return duration(now - line.since);
  if (line.took !== undefined) return duration(line.took);
  return '';
}

/** How much of a countdown is left, 0 to 1, for the closing wedge. */
export function countdownLeft(line, now = Date.now()) {
  if (line?.kind !== 'retrying' || !(line.until > line.from)) return 0;
  return Math.min(1, Math.max(0, (line.until - now) / (line.until - line.from)));
}

/** Whether anything on the line changes with the clock, which is what keeps the shared ticker running. */
export const isLive = line => Boolean(line && (line.kind === 'retrying' || line.since !== undefined));

/** The accessible name of the line: the words, the countdown rounded to the state, never each second. */
export const lineName = line => !line ? '' : [line.text, line.detail].filter(Boolean).join(', ');
