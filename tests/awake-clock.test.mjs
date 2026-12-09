// A laptop sleep is not a child's or a task's silence: the awake clock credits it back.
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";

const extensions = path.resolve(import.meta.dirname, "../agent/extensions");
const load = (file) => import(pathToFileURL(path.join(extensions, file)));
const { createAwakeClock, SUSPEND_MIN_MS } = await load("lib/awake-clock.ts");
const { evaluateChildBreakers, DEFAULT_CHILD_BREAKER_POLICY } = await load("pi-subagents/src/runs/shared/child-circuit-breakers.ts");
const { deriveActivityState, DEFAULT_CONTROL_CONFIG } = await load("pi-subagents/src/runs/shared/subagent-control.ts");
const { watchStall } = await load("pi-background-tasks/src/core/stall-watch.ts");

const MIN = 60_000;
/** Wall and monotonic clocks the test moves by hand: `awake` moves both, `sleep` only the wall clock. */
function machine() {
	let wall = 1_800_000_000_000;
	let mono = 5_000;
	return {
		sources: { wall: () => wall, mono: () => mono },
		now: () => wall,
		awake(ms) { wall += ms; mono += ms; },
		sleep(ms) { wall += ms; },
	};
}

test("the gap is wall time minus monotonic time, and only a real sleep counts", () => {
	const m = machine();
	const clock = createAwakeClock(m.sources);
	m.awake(30_000);
	assert.equal(clock.suspendGap(), 0);
	m.awake(1_000); m.sleep(SUSPEND_MIN_MS - 1);
	assert.equal(clock.suspendGap(), 0, "jitter under five seconds is not a sleep");
	m.awake(2_000); m.sleep(20 * MIN);
	assert.equal(clock.suspendGap(), 20 * MIN);
	assert.equal(clock.suspendGap(), 0, "a gap is reported once");
});

test("credit moves a timestamp forward by the sleep after it and never past now", () => {
	const m = machine();
	const clock = createAwakeClock(m.sources);
	const before = m.now();
	m.awake(2 * MIN); m.sleep(10 * MIN); m.awake(1 * MIN);
	const after = m.now();
	assert.equal(clock.credit(before, after), before + 10 * MIN, "idle for 13 minutes of wall time, 3 awake");
	const wokeAt = m.now();
	m.awake(4 * MIN);
	assert.equal(clock.credit(wokeAt, m.now()), wokeAt, "work after the wake is untouched");
	assert.equal(clock.credit(before, before + MIN), before, "a sleep after `now` is not credited");
	m.sleep(3 * MIN);
	assert.equal(clock.credit(before, m.now()), before + 13 * MIN, "two sleeps add up");
});

test("a healthy child that slept with its laptop is not stopped, a silent one still is", () => {
	const m = machine();
	const clock = createAwakeClock(m.sources);
	const policy = DEFAULT_CHILD_BREAKER_POLICY;
	const startedAt = m.now();
	m.awake(2 * MIN); m.sleep(30 * MIN); m.awake(MIN);
	const observation = { now: m.now(), startedAt, lastProgressAt: startedAt, lastActivityAt: startedAt };
	assert.deepEqual(evaluateChildBreakers(observation, policy, clock), { tripped: false });
	assert.equal(evaluateChildBreakers(observation, policy, { credit: (since) => since }).tripped, true, "without the credit the sleep trips it");
	m.awake(policy.noProgressMs);
	const silent = evaluateChildBreakers({ ...observation, now: m.now() }, policy, clock);
	assert.equal(silent.tripped, true);
	assert.equal(silent.reason, "no_useful_progress");
	assert.equal(silent.evidence.idleMs <= 3 * MIN + policy.noProgressMs, true, "the report counts awake time");
});

test("needs-attention follows awake time", () => {
	const m = machine();
	const clock = createAwakeClock(m.sources);
	const startedAt = m.now();
	m.awake(10_000); m.sleep(45 * MIN); m.awake(5_000);
	const input = { config: { ...DEFAULT_CONTROL_CONFIG, enabled: true }, startedAt, lastActivityAt: startedAt, now: m.now() };
	assert.equal(deriveActivityState({ ...input, clock }), undefined);
	assert.equal(deriveActivityState({ ...input, clock: { credit: (since) => since } }), "needs_attention");
	m.awake(DEFAULT_CONTROL_CONFIG.needsAttentionAfterMs + 1);
	assert.equal(deriveActivityState({ ...input, now: m.now(), clock }), "needs_attention");
});

test("a stalled-task report ignores the time the machine slept", async () => {
	const m = machine();
	const clock = createAwakeClock(m.sources);
	const lastOutputAt = m.now();
	m.awake(MIN); m.sleep(40 * MIN); m.awake(MIN);
	const stalls = [];
	const stop = watchStall({ thresholdMs: 10 * MIN, lastOutputAt: () => lastOutputAt, active: () => true, onStall: (ms) => stalls.push(ms), now: m.now, clock });
	await new Promise((resolve) => setTimeout(resolve, 30));
	stop();
	assert.deepEqual(stalls, [], "two awake minutes of silence is under the ten-minute threshold");
	const stalled = [];
	const stopPlain = watchStall({ thresholdMs: 10 * MIN, lastOutputAt: () => lastOutputAt, active: () => true, onStall: (ms) => stalled.push(ms), now: m.now, clock: { credit: (since) => since } });
	await new Promise((resolve) => setTimeout(resolve, 30));
	stopPlain();
	assert.equal(stalled.length, 1, "the old arithmetic reports the sleep as silence");
});
