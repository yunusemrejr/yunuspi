import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { failureKind, isRetryableAssistantError } from "../core/ai/dist/utils/retry.js";
import { createGoal, stopGate, MAX_STALLS } from "../agent/extensions/lib/goal-state.ts";
import { imageUnderstand } from "../agent/extensions/lib/image-understand.ts";
import { AgentSession } from "../core/coding-agent/dist/core/agent-session.js";

test("JS core retry parity: OpenRouter 'No allowed providers' is model-unavailable and non-retryable", () => {
	const msg = {
		role: "assistant",
		stopReason: "error",
		errorMessage: '404: {"message":"No allowed providers are available for the selected model."}',
	};
	assert.equal(failureKind(msg), "model-unavailable");
	assert.equal(isRetryableAssistantError(msg), false);
});

test("goal stopGate blocks immediately on non-retryable billing/auth/model-unavailable errors", () => {
	const goal = createGoal("Fix parser edge cases", 1000);
	for (const err of [
		"402 status code (no body)",
		'404: {"message":"No allowed providers are available for the selected model."}',
		"401 Unauthorized: invalid api key",
	]) {
		const decision = stopGate(goal, { lastStop: "error", hasPendingMessages: false, lastError: err }, 2000);
		assert.ok(decision, `expected decision for ${err}`);
		assert.equal(decision.goal.status, "blocked");
		assert.equal(decision.nudge, undefined);
		assert.match(decision.notice?.text ?? "", /\/models|\/goal resume/);
	}
});

test("goal stopGate bounds transient error retries by signature and resets on clean progress", () => {
	let goal = createGoal("Run full verification", 1000);
	const d1 = stopGate(goal, { lastStop: "error", hasPendingMessages: false, lastError: "429 Rate Limit Exceeded" }, 2000);
	assert.equal(d1.goal.status, "active");
	assert.equal(d1.goal.faults, 1);
	assert.match(d1.notice?.text ?? "", /Continuing \(1\/3\)/);

	const d2 = stopGate(d1.goal, { lastStop: "error", hasPendingMessages: false, lastError: "429 Rate Limit Exceeded" }, 3000);
	assert.equal(d2.goal.status, "active");
	assert.equal(d2.goal.faults, 2);
	assert.match(d2.notice?.text ?? "", /Continuing \(2\/2\)/);

	const d3 = stopGate(d2.goal, { lastStop: "error", hasPendingMessages: false, lastError: "429 Rate Limit Exceeded" }, 4000);
	assert.equal(d3.goal.status, "blocked");
	assert.equal(d3.nudge, undefined);

	// Distinct transient error after fault 2 still allows a 3rd distinct transient continuation.
	const dDistinct = stopGate(d2.goal, { lastStop: "error", hasPendingMessages: false, lastError: "502 Bad Gateway" }, 4000);
	assert.equal(dDistinct.goal.status, "active");
	assert.equal(dDistinct.goal.faults, 3);
});

test("goal stopGate injects strategy revision at MAX_STALLS even when course is omitted or unavailable", () => {
	const base = createGoal("Investigate flaky build", 1000);
	// Run natural stopGate transitions: nudge 1 sets progressMark (stalls=0), nudge 2 has stalls=1, nudge 3 reaches stalls=MAX_STALLS (2).
	const n1 = stopGate(base, { lastStop: "stop", hasPendingMessages: false }, 2000);
	assert.equal(n1.goal.stalls, 0);
	const n2 = stopGate(n1.goal, { lastStop: "stop", hasPendingMessages: false }, 3000);
	assert.equal(n2.goal.stalls, 1);
	for (const course of [undefined, { verdict: "unavailable" }]) {
		const decision = stopGate(n2.goal, { lastStop: "stop", hasPendingMessages: false, course }, 4000);
		assert.equal(decision.goal.status, "active");
		assert.equal(decision.goal.stalls, MAX_STALLS);
		assert.match(decision.nudge ?? "", /Strategy revision required/);
	}
});

test("imageUnderstand retries once without reasoning on length-empty reply and settles all usage entries", async () => {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yp-img-retry-"));
	const pngPath = path.join(tmp, "dot.png");
	// Valid 1x1 transparent PNG
	fs.writeFileSync(pngPath, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=", "base64"));
	try {
		const usages = [];
		const calls = [];
		const model = { provider: "deepseek", id: "deepseek-vl", input: ["text", "image"], reasoning: true, maxTokens: 4096 };
		const ctx = { cwd: tmp, model, thinkingLevel: "high", modelRegistry: { getAvailable: () => [model], getApiKeyAndHeaders: async () => ({ apiKey: "test-key" }) } };
		const result = await imageUnderstand(
			{ path: pngPath, prompt: "Describe the pixel." },
			tmp,
			undefined,
			ctx,
			{
				onUsage: (u, status) => usages.push({ u, status }),
				complete: async (_m, _p, opts) => {
					calls.push(opts);
					if (calls.length === 1) {
						return { stopReason: "length", content: [{ type: "thinking", thinking: "..." }], usage: { input: 100, output: 2048 } };
					}
					return { stopReason: "stop", content: [{ type: "text", text: "Single transparent pixel." }], usage: { input: 100, output: 20 } };
				},
			},
		);
		assert.equal(calls.length, 2);
		assert.equal(calls[0].reasoning, "low");
		assert.equal("reasoning" in calls[1], false);
		assert.equal(result.observations, "Single transparent pixel.");
		assert.deepEqual(usages.map((x) => x.status), ["pending", "completed", "pending", "completed"]);
		assert.equal(usages[1].u.output, 2048);
		assert.equal(usages[3].u.output, 20);

		// Retry throw must still settle its own pending entry without dropping call 1 usage.
		const failUsages = [];
		let n = 0;
		await assert.rejects(
			() => imageUnderstand(
				{ path: pngPath, prompt: "Describe." },
				tmp,
				undefined,
				ctx,
				{
					onUsage: (u, status) => failUsages.push({ u, status }),
					complete: async () => {
						n++;
						if (n === 1) return { stopReason: "length", content: [], usage: { input: 50, output: 500 } };
						throw new Error("network dropped");
					},
				},
			),
			/network dropped/,
		);
		assert.deepEqual(failUsages.map((x) => x.status), ["pending", "completed", "pending", "failed"]);
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});

test("AgentSession.setActiveToolsByName avoids rebuild on identical set and preserves prefix order on superset", () => {
	const tBash = { name: "bash" };
	const tEdit = { name: "edit" };
	const tRead = { name: "read" };
	const tWrite = { name: "write" };
	const tAlpha = { name: "alpha_browser" };
	const registry = new Map([["bash", tBash], ["edit", tEdit], ["read", tRead], ["write", tWrite], ["alpha_browser", tAlpha]]);
	let rebuilds = 0;
	const fakeSession = {
		_toolRegistry: registry,
		_baseSystemPrompt: "BASE",
		_refreshingTools: false,
		agent: { state: { tools: [tBash, tEdit, tRead, tWrite], systemPrompt: "BASE" } },
		_rebuildSystemPrompt(names) {
			rebuilds++;
			return `PROMPT:${names.join(",")}`;
		},
		_effectiveSystemPrompt() {
			return this._baseSystemPrompt;
		},
	};
	// Identical tool set in a different order -> zero rebuild, exact same tool order.
	AgentSession.prototype.setActiveToolsByName.call(fakeSession, ["write", "read", "bash", "edit"]);
	assert.equal(rebuilds, 0);
	assert.deepEqual(fakeSession.agent.state.tools.map((t) => t.name), ["bash", "edit", "read", "write"]);

	// Superset activation -> existing tools stay in prefix order, newly added tool is appended (not inserted at index 0!).
	AgentSession.prototype.setActiveToolsByName.call(fakeSession, ["alpha_browser", "bash", "edit", "read", "write"]);
	assert.equal(rebuilds, 1);
	assert.deepEqual(fakeSession.agent.state.tools.map((t) => t.name), ["bash", "edit", "read", "write", "alpha_browser"]);

	// Re-registered tool with same name but new object reference -> MUST refresh tool & rebuild!
	const tBashV2 = { name: "bash", v: 2 };
	registry.set("bash", tBashV2);
	AgentSession.prototype.setActiveToolsByName.call(fakeSession, ["bash", "edit", "read", "write", "alpha_browser"]);
	assert.equal(rebuilds, 2);
	assert.equal(fakeSession.agent.state.tools[0], tBashV2);
});
