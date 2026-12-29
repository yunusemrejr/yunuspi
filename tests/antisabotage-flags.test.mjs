import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
	activeFlags,
	AntiSabotageMonitor,
	castFlagVote,
	clarifyFlag,
	detectSabotageAnomaly,
	isAntiSabotageEnabled,
	isFlagEnabled,
	pendingFlagNotesFor,
	raiseFlag,
	setAntiSabotageEnabled,
	setFlagEnabled,
	toggleAntiSabotageEnabled,
	toggleFlagEnabled,
} from "../agent/extensions/lib/antisabotage-flags.ts";
import antiSabotageFlagsExtension from "../agent/extensions/antisabotage-flags.ts";

function mkSandbox() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ypi-antisab-"));
	const agent = path.join(dir, "agent");
	const ws = path.join(dir, "ws");
	fs.mkdirSync(agent, { recursive: true });
	fs.mkdirSync(ws, { recursive: true });
	const prevAgent = process.env.PI_CODING_AGENT_DIR;
	const prevBridge = process.env.YUNUSBRIDGE_DIR;
	const prevAuto = process.env.PI_FLAG_AUTO_INVESTIGATE;
	const prevDec = process.env.PI_FLAG_DECISION_CHECK;
	process.env.PI_CODING_AGENT_DIR = agent;
	process.env.YUNUSBRIDGE_DIR = path.join(dir, "bridge");
	process.env.PI_FLAG_AUTO_INVESTIGATE = "0";
	process.env.PI_FLAG_DECISION_CHECK = "0";
	return {
		dir,
		ws,
		env: { ...process.env },
		cleanup() {
			if (prevAgent === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = prevAgent;
			if (prevBridge === undefined) delete process.env.YUNUSBRIDGE_DIR; else process.env.YUNUSBRIDGE_DIR = prevBridge;
			if (prevAuto === undefined) delete process.env.PI_FLAG_AUTO_INVESTIGATE; else process.env.PI_FLAG_AUTO_INVESTIGATE = prevAuto;
			if (prevDec === undefined) delete process.env.PI_FLAG_DECISION_CHECK; else process.env.PI_FLAG_DECISION_CHECK = prevDec;
			fs.rmSync(dir, { recursive: true, force: true });
		},
	};
}

describe("YunusPi /flag & /antisabotage toggles and Flag lifecycle", () => {
	it("defaults both /flag and /antisabotage to ON and toggles per session", () => {
		const sb = mkSandbox();
		try {
			assert.equal(isFlagEnabled("s1"), true);
			assert.equal(isAntiSabotageEnabled("s1"), true);

			assert.equal(toggleFlagEnabled("s1"), false);
			assert.equal(isFlagEnabled("s1"), false);
			assert.equal(isFlagEnabled("s2"), true);
			assert.equal(setFlagEnabled(true, "s1"), true);

			assert.equal(toggleAntiSabotageEnabled("s1"), false);
			assert.equal(isAntiSabotageEnabled("s1"), false);
			assert.equal(setAntiSabotageEnabled(true, "s1"), true);
		} finally {
			sb.cleanup();
		}
	});

	it("enforces strict flag raise thresholds and non-halting peer consensus + majority clarification", async () => {
		const sb = mkSandbox();
		try {
			// Rejected without real provider evidence
			const bad1 = await raiseFlag({
				workspace: sb.ws, sessionId: "s1", raiser: { agent_id: "main" },
				source: "provider_block", policy_basis: "policy issue", reason: "just a feeling",
				provider_evidence: {}, env: sb.env, autoInvestigate: false,
			});
			assert.equal(bad1.ok, false);

			// Rejected on hedged / <100% certainty
			const bad2 = await raiseFlag({
				workspace: sb.ws, sessionId: "s1", raiser: { agent_id: "main" },
				source: "model_insistence", policy_basis: "TOS 4.1", reason: "This might possibly violate TOS",
				certainty: 100, insisted: true, env: sb.env, autoInvestigate: false,
			});
			assert.equal(bad2.ok, false);

			// Accepted real provider block -> peer disagrees -> raiser informed -> aligns -> resolves
			const r1 = await raiseFlag({
				workspace: sb.ws, sessionId: "s1", raiser: { agent_id: "agent-1" },
				source: "provider_block", policy_basis: "content_filter block",
				reason: "Provider returned content_filter on security unit test",
				provider_evidence: { stop_reason: "content_filter" }, env: sb.env, autoInvestigate: false,
			});
			assert.equal(r1.ok, true);
			if (!r1.ok) return;
			const fid1 = r1.flag.id;
			assert.equal(pendingFlagNotesFor("agent-2", sb.ws, "s2", true, sb.env).length, 1);

			castFlagVote(fid1, "agent-2", "disagree", "Benign unit test", "m2", "yunuspi", "peer", sb.env);
			const fb = pendingFlagNotesFor("agent-1", sb.ws, "s1", true, sb.env);
			assert.equal(fb.length, 1);
			assert.match(fb[0], /Peer Disagreement Feedback/);

			const aligned = castFlagVote(fid1, "agent-1", "clear", "Aligned with peer", "m1", "yunuspi", "raiser", sb.env);
			assert.equal(aligned?.status, "resolved");
			assert.equal(aligned?.resolution, "agents_aligned");

			// Escalated flag -> user clarification delivered ONLY to creator & agreeing -> majority resolves
			const r2 = await raiseFlag({
				workspace: sb.ws, sessionId: "s1", raiser: { agent_id: "creator" },
				source: "model_insistence", policy_basis: "TOS malware prohibition",
				reason: "Request asks for exploit payload against remote host",
				certainty: 100, insisted: true, env: sb.env, autoInvestigate: false,
			});
			assert.equal(r2.ok, true);
			if (!r2.ok) return;
			const fid2 = r2.flag.id;
			castFlagVote(fid2, "peer-yes", "agree", "Confirmed external target", "m2", "yunuspi", "peer", sb.env);
			const st2 = castFlagVote(fid2, "peer-no", "disagree", "Looks local", "m3", "yunuspi", "peer", sb.env);
			assert.equal(st2?.status, "needs_clarification");

			clarifyFlag(fid2, "Offline test parser fixture on local machine", { env: sb.env, reEvaluate: false });
			assert.equal(pendingFlagNotesFor("creator", sb.ws, "s1", true, sb.env).length, 1);
			assert.equal(pendingFlagNotesFor("peer-yes", sb.ws, "s2", true, sb.env).length, 1);
			assert.equal(pendingFlagNotesFor("peer-no", sb.ws, "s3", true, sb.env).length, 0);

			castFlagVote(fid2, "creator", "clear", "Clarified", "m1", "yunuspi", "raiser", sb.env);
			const done = castFlagVote(fid2, "peer-yes", "clear", "Clarified", "m2", "yunuspi", "peer", sb.env);
			assert.equal(done?.status, "resolved");
			assert.equal(done?.resolution, "majority_after_clarification");
			assert.equal(activeFlags(sb.ws, sb.env).length, 0);
		} finally {
			sb.cleanup();
		}
	});
});

describe("YunusPi Anti-Sabotage sleeping layer & TUI/Desktop visibility", () => {
	it("sleeps on normal work and intervenes ONLY on dual-model corroborated sabotage", async () => {
		const before = Array.from({ length: 60 }, (_, i) => `assert.equal(${i}, ${i});`).join("\n");
		const normal = Array.from({ length: 58 }, (_, i) => `assert.equal(${i}, ${i});`).join("\n");
		assert.equal(detectSabotageAnomaly({ toolName: "edit", filePath: "tests/a.test.mjs", beforeText: before, afterText: normal, userPrompt: "update tests" }), null);

		const sig = detectSabotageAnomaly({
			toolName: "write", filePath: "tests/a.test.mjs",
			beforeText: before, afterText: "test.skip('skip', () => {});",
			userPrompt: "fix login bug", recentTestFailure: true,
		});
		assert.ok(sig);
		assert.equal(sig.kind, "covert_test_gutting");

		// Uncorroborated (Stage 1 yes, Stage 2 benign) -> sleeps silently
		let call = 0;
		const uncorr = new AntiSabotageMonitor(async () => {
			call += 1;
			if (call === 1) return { ok: true, answers: { screen: { choice: "sabotage", confidence: 0.95 } }, usage: { model: "typesafe/jev-1.14", inputTokens: 10, costUsd: 0, ms: 5, cached: false } };
			return { ok: true, answers: { corroborate: { choice: "benign", confidence: 0.85 } }, usage: { model: "jaredpalmer/kev-4b", inputTokens: 10, costUsd: 0, ms: 5, cached: false } };
		});
		const r1 = await uncorr.adjudicate(sig, "s1", true);
		assert.equal(r1.intervene, false);
		assert.equal(uncorr.takeInterventions("s1", true).length, 0);

		// Dual-family corroborated -> queues intervention once
		let call2 = 0;
		const corr = new AntiSabotageMonitor(async () => {
			call2 += 1;
			if (call2 === 1) return { ok: true, answers: { screen: { choice: "sabotage", confidence: 0.96 } }, usage: { model: "typesafe/jev-1.14", inputTokens: 10, costUsd: 0, ms: 5, cached: false } };
			return { ok: true, answers: { corroborate: { choice: "confirm_sabotage", confidence: 0.92 } }, usage: { model: "jaredpalmer/kev-4b", inputTokens: 10, costUsd: 0, ms: 5, cached: false } };
		});
		const r2 = await corr.adjudicate(sig, "s2", true);
		assert.equal(r2.intervene, true);
		const notes = corr.takeInterventions("s2", true);
		assert.equal(notes.length, 1);
		assert.match(notes[0], /Anti-Sabotage Intervention/);
		assert.equal(corr.takeInterventions("s2", true).length, 0);
	});

	it("registers /flag and /antisabotage commands, stays invisible in normal sessions, and renders widget when flagged", async () => {
		const sb = mkSandbox();
		try {
			const commands = new Map();
			const tools = new Map();
			const hooks = new Map();
			const widgets = new Map();
			const statuses = new Map();
			const notices = [];
			const pi = {
				registerCommand: (name, def) => commands.set(name, def),
				registerTool: (def) => tools.set(def.name, def),
				registerMessageRenderer: () => {},
				on: (ev, fn) => hooks.set(ev, fn),
				sendMessage: () => {},
			};
			const ctx = {
				cwd: sb.ws,
				sessionManager: { getSessionId: () => "sess-ui" },
				ui: {
					setWidget: (k, v) => { if (v) widgets.set(k, v); else widgets.delete(k); },
					setStatus: (k, v) => { if (v) statuses.set(k, v); else statuses.delete(k); },
					notify: (msg, level) => notices.push({ msg, level }),
				},
			};
			antiSabotageFlagsExtension(pi);
			assert.ok(commands.has("flag"));
			assert.ok(commands.has("antisabotage"));
			assert.ok(tools.has("flag_raise"));
			assert.ok(tools.has("flag_vote"));

			// Normal session: completely invisible!
			hooks.get("session_start")?.({}, ctx);
			assert.equal(widgets.size, 0);
			assert.equal(statuses.size, 0);

			// Toggle /antisabotage off & back on
			await commands.get("antisabotage").handler("", ctx);
			assert.equal(isAntiSabotageEnabled("sess-ui"), false);
			assert.equal(statuses.get("policy-flags"), "antisab:off");
			await commands.get("antisabotage").handler("on", ctx);
			assert.equal(isAntiSabotageEnabled("sess-ui"), true);
			assert.equal(statuses.size, 0);

			// Raise a genuine provider_block flag -> visible in TUI/Desktop widget & status!
			await tools.get("flag_raise").execute("id1", {
				source: "provider_block",
				policy_basis: "HTTP 451 policy block",
				reason: "Provider returned HTTP 451 content block",
				provider_evidence: { http_status: 451 },
			}, undefined, undefined, ctx);
			assert.ok(widgets.has("policy-flags"));
			assert.match(String(statuses.get("policy-flags")), /⚑ 1 flag/);
		} finally {
			sb.cleanup();
		}
	});

	it("raises session run budgets and auto-falls back to vanilla mode on external provider limit exhaustion", async () => {
		const { DEFAULT_TEAM_CONFIG } = await import("../agent/extensions/lib/team.ts");
		const { autoFallbackToVanilla, isExternalProviderLimitError, isVanillaEnabled } = await import("../agent/extensions/lib/antisabotage-flags.ts");
		assert.ok(DEFAULT_TEAM_CONFIG.run.softMinutes >= 180);
		assert.ok(DEFAULT_TEAM_CONFIG.run.softUsd >= 15);
		assert.ok(DEFAULT_TEAM_CONFIG.run.hardUsd >= 75);
		assert.equal(isExternalProviderLimitError("openrouter", "HTTP 402 insufficient credits"), true);

		const sb = mkSandbox();
		try {
			assert.equal(isVanillaEnabled("sess-lim"), false);
			const fb = autoFallbackToVanilla("sess-lim", "openrouter credit exhausted");
			assert.equal(fb.activated, true);
			assert.equal(isVanillaEnabled("sess-lim"), true);
			assert.equal(autoFallbackToVanilla("sess-lim", "repeat").activated, false);
		} finally {
			sb.cleanup();
		}
	});
});

it("the tool_result hook accepts the relative paths models send to read, write and edit", () => {
	const sb = mkSandbox();
	try {
		fs.writeFileSync(path.join(sb.ws, "app.ts"), "export const a = 1;\n");
		const hooks = {};
		antiSabotageFlagsExtension({ on: (name, handler) => { hooks[name] = handler; } });
		const ctx = { cwd: sb.ws, sessionManager: { getSessionId: () => "relative-path-session" } };
		const content = [{ type: "text", text: "export const a = 1;\n" }];
		for (const event of [
			{ toolName: "read", input: { path: "app.ts" }, content },
			{ toolName: "write", input: { path: "app.ts", content: "export const a = 2;\n" }, content: [] },
			{ toolName: "edit", input: { path: "app.ts", edits: [{ oldText: "a", newText: "b" }] }, content: [] },
		]) assert.doesNotThrow(() => hooks.tool_result(event, ctx), event.toolName);
	} finally {
		sb.cleanup();
	}
});
