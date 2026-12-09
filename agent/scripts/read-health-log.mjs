#!/usr/bin/env node
// Reads the per-session health log (logs/health/<session>-<segment>.jsonl.gz).
//   read-health-log.mjs [session-id-part]             event counts as JSON
//   read-health-log.mjs [session-id-part] --summary   where the time, money and errors went
//   read-health-log.mjs [session-id-part] --timeline  one line per event, oldest first (--all keeps the noisy kinds)
//   read-health-log.mjs [session-id-part] --events    the raw events as JSON lines
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { gunzipSync } from 'node:zlib';

const READ_LIMIT = 32 * 1024 * 1024;
const NOISY = new Set(['ml.radar.rank', 'guardian.observing', 'ml.evidence.route', 'hook', 'tool.call', 'capability.health']);

/** Events of every segment whose file name contains `filter`, oldest first. */
export function readHealthEvents(dir, filter = '') {
  const names = fs.existsSync(dir) ? fs.readdirSync(dir).filter(name => name.endsWith('.jsonl.gz') && name.includes(filter)).sort().slice(-2000) : [];
  const events = [], errors = [];
  for (const name of names) {
    try {
      const file = path.join(dir, name);
      if (fs.statSync(file).size > READ_LIMIT) throw Error('segment exceeds reader limit');
      for (const line of gunzipSync(fs.readFileSync(file), { maxOutputLength: READ_LIMIT }).toString().split('\n')) {
        if (line) events.push({ segment: name, ...JSON.parse(line) });
      }
    } catch (error) {
      errors.push({ segment: name, error: error.code ?? 'invalid-or-incomplete-segment' });
    }
  }
  events.sort((a, b) => a.t - b.t);
  return { files: names.length, events, errors };
}

const seconds = ms => `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)}s`;
const clock = t => new Date(t).toISOString().slice(11, 23);
const usd = value => `$${value < 0.01 && value > 0 ? value.toFixed(5) : value.toFixed(2)}`;

function top(rows, by, count = 5) {
  return [...rows].sort((a, b) => by(b) - by(a)).slice(0, count);
}

/** Plain-text account of a set of events: totals, the slowest steps, every error. */
export function summarizeHealth(events) {
  if (!events.length) return ['No events.'];
  const lines = [];
  const first = events[0].t, last = events.at(-1).t;
  const start = events.find(event => event.kind === 'session.start' && event.pid !== undefined);
  lines.push(`Span ${new Date(first).toISOString()} to ${new Date(last).toISOString()} (${seconds(last - first)}), ${events.length} events`);
  if (start) lines.push(`Session: core ${start.core ?? '?'}, node ${start.node ?? '?'}, ${start.platform ?? '?'}, mode ${start.mode ?? '?'}, model ${start.provider ?? '?'}/${start.model ?? '?'}, thinking ${start.thinking ?? '?'}`);

  const inferences = events.filter(event => event.kind === 'inference.end');
  if (inferences.length) {
    const sum = key => inferences.reduce((total, event) => total + (event[key] ?? 0), 0);
    lines.push('', `Model calls: ${inferences.length}; waiting for the first byte ${seconds(sum('waitMs'))}, streaming ${seconds(sum('durationMs'))}; tokens in ${sum('inputTokens')}, cached ${sum('cacheRead')}, out ${sum('outputTokens')}`);
    const routes = new Map();
    for (const event of inferences) {
      const key = `${event.provider ?? '?'}/${event.model ?? '?'}`;
      const row = routes.get(key) ?? routes.set(key, { calls: 0, cost: 0, unpriced: 0, ms: 0 }).get(key);
      row.calls++; row.ms += (event.waitMs ?? 0) + (event.durationMs ?? 0);
      if (typeof event.costUsd === 'number') row.cost += event.costUsd; else row.unpriced++;
      if (event.costComplete === false) row.partial = true;
    }
    for (const [route, row] of routes) lines.push(`  ${route}: ${row.calls} calls, ${seconds(row.ms)}, ${usd(row.cost)}${row.partial ? ' (partial estimate)' : ''}${row.unpriced ? `, ${row.unpriced} without a price` : ''}`);
    const outcomes = Object.entries(Object.groupBy(inferences, event => event.outcome ?? 'unknown')).map(([outcome, rows]) => `${outcome} ${rows.length}`);
    lines.push(`  Outcomes: ${outcomes.join(', ')}`);
    for (const event of top(inferences, event => (event.waitMs ?? 0) + (event.durationMs ?? 0))) {
      lines.push(`  slow ${clock(event.t)} ${event.model ?? '?'}: wait ${seconds(event.waitMs ?? 0)}, stream ${seconds(event.durationMs ?? 0)}, out ${event.outputTokens ?? '?'}`);
    }
  }

  const results = events.filter(event => event.kind === 'tool.result');
  if (results.length) {
    lines.push('', `Tool results: ${results.length}, ${results.filter(event => event.isError).length} errors, ${seconds(results.reduce((total, event) => total + (event.durationMs ?? 0), 0))} in tools`);
    const tools = Object.entries(Object.groupBy(results, event => event.tool ?? '?')).map(([tool, rows]) => ({ tool, calls: rows.length, errors: rows.filter(event => event.isError).length, ms: rows.reduce((total, event) => total + (event.durationMs ?? 0), 0), chars: rows.reduce((total, event) => total + (event.chars ?? 0), 0) }));
    for (const row of top(tools, row => row.ms, 8)) lines.push(`  ${row.tool}: ${row.calls} calls, ${seconds(row.ms)}, ${row.errors} errors, ${row.chars} characters returned`);
  }

  const hooks = events.filter(event => event.kind === 'hook.slow' || event.kind === 'hook.error');
  if (hooks.length) {
    lines.push('', `Slow or failing hooks: ${hooks.length}`);
    const owners = Object.entries(Object.groupBy(hooks, event => `${event.owner ?? '?'} ${event.hook ?? '?'}`)).map(([key, rows]) => ({ key, count: rows.length, errors: rows.filter(event => event.isError).length, ms: rows.reduce((total, event) => total + (event.durationMs ?? 0), 0) }));
    for (const row of top(owners, row => row.ms, 8)) lines.push(`  ${row.key}: ${row.count} times, ${seconds(row.ms)}, ${row.errors} errors`);
  }

  const notices = events.filter(event => event.kind === 'notice');
  if (notices.length) {
    lines.push('', `Harness messages put into the conversation: ${notices.length}`);
    const kinds = Object.entries(Object.groupBy(notices, event => event.type ?? '?')).map(([type, rows]) => ({ type, count: rows.length, chars: rows.reduce((total, event) => total + (event.chars ?? 0), 0) }));
    for (const row of top(kinds, row => row.count, 12)) lines.push(`  ${row.type}: ${row.count} times, ${row.chars} characters`);
  }

  const decisions = events.filter(event => event.kind === 'ml.jev.used' || event.kind === 'ml.jev.skipped');
  if (decisions.length) {
    const used = decisions.filter(event => event.kind === 'ml.jev.used');
    lines.push('', `Decision model: ${used.length} answers (${used.filter(event => event.cached).length} cached), ${decisions.length - used.length} skipped, ${seconds(decisions.reduce((total, event) => total + (event.durationMs ?? 0), 0))}`);
    const sites = Object.entries(Object.groupBy(decisions, event => `${event.site ?? '?'}${event.kind === 'ml.jev.skipped' ? ` skipped:${event.reason ?? '?'}` : ''}`));
    for (const [site, rows] of sites) lines.push(`  ${site}: ${rows.length}`);
  }

  const gaps = [];
  for (let i = 1; i < events.length; i++) if (events[i].t - events[i - 1].t >= 45_000) gaps.push({ ms: events[i].t - events[i - 1].t, before: events[i - 1], after: events[i] });
  if (gaps.length) {
    lines.push('', `Quiet stretches of 45 s or more: ${gaps.length}, ${seconds(gaps.reduce((total, gap) => total + gap.ms, 0))} in total`);
    for (const gap of top(gaps, gap => gap.ms, 8)) lines.push(`  ${seconds(gap.ms)} after ${clock(gap.before.t)} ${gap.before.kind}${gap.before.tool ? ` ${gap.before.tool}` : ''}, until ${gap.after.kind}${gap.after.tool ? ` ${gap.after.tool}` : ''}`);
  }

  const failures = events.filter(event => typeof event.error === 'string' || event.kind.endsWith('.error') || (event.kind === 'proc' && event.lagMs));
  if (failures.length) {
    lines.push('', `Errors and stalls: ${failures.length}`);
    for (const event of failures.slice(-40)) lines.push(`  ${clock(event.t)} ${event.kind}${event.tool ? ` ${event.tool}` : ''}${event.owner ? ` ${event.owner}` : ''}${event.lagMs ? ` event loop blocked ${seconds(event.lagMs)}` : ''}${event.error ? `: ${event.error}` : ''}`);
  }
  return lines;
}

/** One line per event; the gap column shows waits of a second or more. */
export function healthTimeline(events, { all = false } = {}) {
  const lines = [];
  let previous;
  for (const event of events) {
    if (!all && NOISY.has(event.kind)) continue;
    const { segment: _segment, v: _v, t, kind, ...rest } = event;
    const gap = previous === undefined || t - previous < 1000 ? '' : `+${seconds(t - previous)}`;
    previous = t;
    const fields = Object.entries(rest).map(([key, value]) => `${key}=${typeof value === 'string' && /\s/.test(value) ? JSON.stringify(value) : value}`).join(' ');
    lines.push(`${clock(t)} ${gap.padStart(7)} ${kind}${fields ? ` ${fields}` : ''}`);
  }
  return lines;
}

function main(args) {
  const flags = new Set(args.filter(arg => arg.startsWith('--')));
  const filter = args.find(arg => !arg.startsWith('--')) ?? '';
  const agentDir = process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), '.pi', 'agent');
  const { files, events, errors } = readHealthEvents(path.join(agentDir, 'logs', 'health'), filter);
  if (flags.has('--events')) for (const event of events) console.log(JSON.stringify(event));
  else if (flags.has('--timeline')) console.log(healthTimeline(events, { all: flags.has('--all') }).join('\n'));
  else if (flags.has('--summary')) console.log(summarizeHealth(events).join('\n'));
  else {
    const counts = {};
    for (const event of events) counts[event.kind] = (counts[event.kind] ?? 0) + 1;
    console.log(JSON.stringify({ files, events: events.length, counts, errors }, null, 2));
    return;
  }
  if (errors.length) console.error(JSON.stringify({ errors }));
}

if (process.argv[1] && path.resolve(process.argv[1]) === import.meta.filename) main(process.argv.slice(2));
