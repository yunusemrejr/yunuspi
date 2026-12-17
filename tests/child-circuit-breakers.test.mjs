import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const root = path.resolve(import.meta.dirname, "..");
const agent = [path.join(root, "agent"), path.resolve(root, "..")].find((candidate) =>
	fs.existsSync(path.join(candidate, "extensions/pi-subagents/src/runs/shared/child-circuit-breakers.ts")),
);
const {
	DEFAULT_CHILD_BREAKER_POLICY,
	TOOL_TIMEOUT_MARGIN_MS,
	evaluateChildBreakers,
	explicitToolTimeoutMs,
	resolveChildBreakerPolicy,
} = await import(pathToFileURL(path.join(agent, "extensions/pi-subagents/src/runs/shared/child-circuit-breakers.ts")));

test("per-child tool-call cap asks for a wrap-up first, then trips after the grace", () => {
	assert.equal(DEFAULT_CHILD_BREAKER_POLICY.maxToolCalls, 48);
	assert.equal(DEFAULT_CHILD_BREAKER_POLICY.wrapUpGraceToolCalls, 12);
	assert.deepEqual(
		evaluateChildBreakers({ now: 100, startedAt: 100, lastProgressAt: 100, toolCalls: 47 }),
		{ tripped: false },
	);
	const wrapUp = evaluateChildBreakers({ now: 100, startedAt: 100, lastProgressAt: 100, toolCalls: 48 });
	assert.equal(wrapUp.tripped, false);
	assert.match(wrapUp.wrapUp?.detail ?? "", /48 tool calls/);
	assert.deepEqual(
		evaluateChildBreakers({ now: 100, startedAt: 100, lastProgressAt: 100, toolCalls: 59, wrapUpRequested: true }),
		{ tripped: false },
	);
	const verdict = evaluateChildBreakers({ now: 100, startedAt: 100, lastProgressAt: 100, toolCalls: 60, wrapUpRequested: true });
	assert.equal(verdict.tripped, true);
	if (verdict.tripped) {
		assert.equal(verdict.reason, "excessive_tool_calls");
		assert.deepEqual(verdict.evidence, { toolCalls: 60, limit: 60 });
	}
});

test("tool-call cap is independently configurable and terminal children are ignored", () => {
	const policy = resolveChildBreakerPolicy({ PI_SUBAGENT_MAX_CHILD_TOOLS: "7" });
	assert.equal(policy.maxToolCalls, 7);
	assert.equal(
		evaluateChildBreakers({ now: 100, startedAt: 100, lastProgressAt: 100, toolCalls: 7 + policy.wrapUpGraceToolCalls, wrapUpRequested: true }, policy).reason,
		"excessive_tool_calls",
	);
	assert.deepEqual(
		evaluateChildBreakers({ now: 100, startedAt: 100, lastProgressAt: 100, toolCalls: 999, terminal: true }, policy),
		{ tripped: false },
	);
});

const MIN = 60_000;
const T0 = 1_000_000;
const idlePolicy = { ...DEFAULT_CHILD_BREAKER_POLICY, noProgressMs: 15 * MIN, staleActivityMs: 20 * MIN };

test("a bounded tool call holds the idle clocks until its own timeout plus margin has passed", () => {
	const silentSince = (now, toolsInFlight) => evaluateChildBreakers({
		now,
		startedAt: T0,
		lastActivityAt: T0,
		lastProgressAt: T0,
		toolsInFlight,
	}, idlePolicy);
	// 25 min silent inside a 30 min bash timeout: neither idle clock trips.
	assert.deepEqual(silentSince(T0 + 25 * MIN, [{ startedAt: T0, timeoutMs: 30 * MIN }]), { tripped: false });
	// Past timeout + 2 min margin: the clocks run again from the last real progress and trip.
	const stuck = silentSince(T0 + 33 * MIN, [{ startedAt: T0, timeoutMs: 30 * MIN }]);
	assert.equal(stuck.tripped, true);
	assert.equal(stuck.reason, "no_useful_progress");
});

test("a tool call without an explicit timeout pauses nothing, and one unbounded call among bounded ones pauses nothing", () => {
	const unbounded = evaluateChildBreakers({ now: T0 + 16 * MIN, startedAt: T0, lastProgressAt: T0, toolsInFlight: [{ startedAt: T0 }] }, idlePolicy);
	assert.equal(unbounded.tripped, true);
	assert.equal(unbounded.reason, "no_useful_progress");
	const mixed = evaluateChildBreakers({
		now: T0 + 16 * MIN,
		startedAt: T0,
		lastProgressAt: T0,
		toolsInFlight: [{ startedAt: T0, timeoutMs: 30 * MIN }, { startedAt: T0 }],
	}, idlePolicy);
	assert.equal(mixed.tripped, true);
	assert.equal(mixed.reason, "no_useful_progress");
});

test("explicitToolTimeoutMs reads bash's timeout in seconds and accepts only a finite positive number", () => {
	assert.equal(explicitToolTimeoutMs("bash", { command: "npm test", timeout: 120 }), 120_000);
	assert.equal(explicitToolTimeoutMs("bash", { timeout: 0.5 }), 500);
	for (const args of [undefined, null, {}, { timeout: 0 }, { timeout: -5 }, { timeout: Number.NaN }, { timeout: Number.POSITIVE_INFINITY }, { timeout: "120" }]) {
		assert.equal(explicitToolTimeoutMs("bash", args), undefined, JSON.stringify(args));
	}
	assert.equal(explicitToolTimeoutMs("read", { timeout: 5 }), undefined);
	assert.equal(TOOL_TIMEOUT_MARGIN_MS, 2 * MIN);
});
