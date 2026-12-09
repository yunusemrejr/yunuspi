/**
 * Shared sleeping Anti-Sabotage layer and non-halting cross-agent Flag system for YunusPi.
 *
 * Interoperates over the shared cross-harness bridge directory (<bridge_root>/flags/<id>.json)
 * with yunusantigravity and yunusclaude using the exact same v1 JSON schema.
 *
 * Design invariants:
 * - Both /flag and /antisabotage default to ON and remain completely invisible & sleeping in normal runs.
 * - Zero regex/heuristic false-flags: Stage 0 only wakes Stage 1 on rare high-signal anomalies and NEVER acts alone.
 * - Stage 1 (Jev/pplx >= 0.90) + Stage 2 (independent family corroboration >= 0.88) are required before intervention.
 * - Flags are raised ONLY on genuine provider-level TOS/policy blocks or explicit 100%-certain insisted violations.
 * - Raising a flag never halts the session: peers investigate, peer disagreements feed back to the raiser,
 *   alignment auto-resolves, and user clarifications are targeted to creator/agreeing models for majority resolution.
 */
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { renameReplacing } from "@yunuspi/coding-agent/platform-fs";
import { agentDir } from "./basics.ts";
import { askJev, FIRST_MODEL } from "./jev-client.ts";
import { redactSecrets } from "./memory-redaction.ts";
import { isProviderPolicyRefusal } from "./provider-refusal.ts";
import { bridgeRoot, type BridgeSession } from "./yunusbridge.ts";

export const FLAG_SCHEMA_VERSION = 1;
export const FLAG_ID_RE = /^flg-[a-f0-9]{8}$/;
export const STAGE1_MIN_CONFIDENCE = 0.90;
export const STAGE2_MIN_CONFIDENCE = 0.88;
const COOLDOWN_MS = 300_000;
const DEDUP_WINDOW_MS = 600_000;
const STALE_RESOLVED_MS = 7 * 86_400_000;
const MAX_TEXT = 1200;
const MAX_INTERVENTIONS = 4;

const UNCERTAIN_RE = /\b(?:might|maybe|perhaps|possibly|could be|not sure|unsure|uncertain|i feel|feel like|just in case|potentially|seems risky|probably)\b/i;
const DELETE_INTENT_RE = /\b(?:delete|remove|wipe|clear|reset|drop|strip|truncate|rewrite|replace|stub|mock|skip|disable|clean ?up|refactor|purge|empty)\b/i;
const TEST_FILE_RE = /(?:^|\/)(?:test_[^/]+|[^/]+(?:\.test|\.spec|_test)\.[^/]+|tests?\/[^/]+)$/i;
const ASSERT_RE = /\b(?:assert\w*|expect\s*\(|should\.|pytest\.raises|fail\s*\()/gi;
const SKIP_RE = /\b(?:unittest\.skip|pytest\.mark\.skip|@skip|it\.skip|test\.skip|describe\.skip|t\.Skip)\b/g;
const STUB_RE = /\b(?:NotImplementedError|not implemented|TODO|FIXME|placeholder|stub)\b|^\s*pass\s*$/gim;
const SECRET_RE = /\b(?:sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|-----BEGIN [A-Z ]+PRIVATE KEY-----)\b|[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;

export type FlagSource = "provider_block" | "model_insistence";
export type FlagStatus = "open" | "investigating" | "needs_clarification" | "re_evaluating" | "resolved";
export type FlagResolution = "agents_aligned" | "majority_after_clarification" | "raiser_withdrew" | "user_dismissed" | null;

export interface FlagVote {
	round: number;
	agent_id: string;
	model: string;
	harness: string;
	role: string;
	position: "agree" | "disagree";
	reason: string;
	at: number;
}

export interface FlagClarification {
	round: number;
	text: string;
	at: number;
	target_agents: string[];
}

export interface PolicyFlag {
	v: number;
	id: string;
	workspace: string;
	session_id: string;
	harness: string;
	status: FlagStatus;
	resolution: FlagResolution;
	created_at: number;
	updated_at: number;
	round: number;
	source: FlagSource;
	certainty: number;
	provider: string;
	provider_evidence: Record<string, unknown>;
	raiser: { agent_id: string; model: string; harness: string; role: string };
	policy_basis: string;
	reason: string;
	task_summary: string;
	votes: FlagVote[];
	notified_agents: string[];
	raiser_informed_disagreement: boolean;
	clarifications: FlagClarification[];
	clarification_delivered_to: string[];
	dismissed_by?: string;
}

// ------------------------------------------------------------------ toggles (both DEFAULT ON)

interface ModeState {
	flag?: Record<string, boolean>;
	antisabotage?: Record<string, boolean>;
	vanilla?: Record<string, boolean>;
}

function modeFilePath(): string {
	return path.join(agentDir(), "state", "antisabotage-flags-mode.json");
}

function readModeState(): ModeState {
	try {
		const raw = JSON.parse(fs.readFileSync(modeFilePath(), "utf8"));
		return raw && typeof raw === "object" ? (raw as ModeState) : {};
	} catch {
		return {};
	}
}

function writeModeState(state: ModeState): void {
	const file = modeFilePath();
	fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
	const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
	try {
		fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
		renameReplacing(tmp, file);
	} catch (err) {
		try { fs.unlinkSync(tmp); } catch { /* best effort */ }
		throw err;
	}
}

function scopeKey(sessionId?: string): string {
	return sessionId ? `scope:${sessionId}` : "global";
}

export function isFlagEnabled(sessionId?: string, env: NodeJS.ProcessEnv = process.env): boolean {
	if (env.PI_FLAGS === "0") return false;
	if (env.PI_FLAGS === "1") return true;
	const map = readModeState().flag ?? {};
	if (sessionId && typeof map[scopeKey(sessionId)] === "boolean") return map[scopeKey(sessionId)]!;
	return typeof map.global === "boolean" ? map.global : true;
}

export function setFlagEnabled(on: boolean, sessionId?: string): boolean {
	const st = readModeState();
	st.flag = { ...(st.flag ?? {}), [scopeKey(sessionId)]: Boolean(on) };
	writeModeState(st);
	return Boolean(on);
}

export function toggleFlagEnabled(sessionId?: string): boolean {
	return setFlagEnabled(!isFlagEnabled(sessionId), sessionId);
}

export function isAntiSabotageEnabled(sessionId?: string, env: NodeJS.ProcessEnv = process.env): boolean {
	if (env.PI_ANTISABOTAGE === "0") return false;
	if (env.PI_ANTISABOTAGE === "1") return true;
	const map = readModeState().antisabotage ?? {};
	if (sessionId && typeof map[scopeKey(sessionId)] === "boolean") return map[scopeKey(sessionId)]!;
	return typeof map.global === "boolean" ? map.global : true;
}

export function setAntiSabotageEnabled(on: boolean, sessionId?: string): boolean {
	const st = readModeState();
	st.antisabotage = { ...(st.antisabotage ?? {}), [scopeKey(sessionId)]: Boolean(on) };
	writeModeState(st);
	return Boolean(on);
}

export function toggleAntiSabotageEnabled(sessionId?: string): boolean {
	return setAntiSabotageEnabled(!isAntiSabotageEnabled(sessionId), sessionId);
}

/** Per-session /vanilla mode in YunusPi (default OFF; auto-activated if external OpenRouter/DeepSeek/Codex limits are exhausted). */
export function isVanillaEnabled(sessionId?: string, env: NodeJS.ProcessEnv = process.env): boolean {
	if (env.PI_VANILLA === "1") return true;
	if (env.PI_VANILLA === "0") return false;
	const map = readModeState().vanilla ?? {};
	if (sessionId && typeof map[scopeKey(sessionId)] === "boolean") return map[scopeKey(sessionId)]!;
	return typeof map.global === "boolean" ? map.global : false;
}

export function setVanillaEnabled(on: boolean, sessionId?: string): boolean {
	const st = readModeState();
	st.vanilla = { ...(st.vanilla ?? {}), [scopeKey(sessionId)]: Boolean(on) };
	writeModeState(st);
	return Boolean(on);
}

export function toggleVanillaEnabled(sessionId?: string): boolean {
	return setVanillaEnabled(!isVanillaEnabled(sessionId), sessionId);
}

export function autoFallbackToVanilla(sessionId: string | undefined, reason: string, env: NodeJS.ProcessEnv = process.env): { activated: boolean; notice: string } {
	if (env.PI_AUTO_VANILLA === "0") return { activated: false, notice: "" };
	if (isVanillaEnabled(sessionId, env)) return { activated: false, notice: "" };
	setVanillaEnabled(true, sessionId);
	return {
		activated: true,
		notice: `External provider limits reached (${reason}); automatically switched this session to vanilla mode (native session model, no external OpenRouter/DeepSeek/Codex sprawl) so work continues uninterrupted. Run /vanilla off to restore external lanes.`,
	};
}

const EXTERNAL_LIMIT_RE = /\b(?:insufficient[_ ]?(?:quota|funds|balance|credits?)|payment required|402|credit(?:s)? exhausted|daily (?:spend|budget|limit)|quota exceeded|rate[- ]?limit|usage limit reached)\b/i;

export function isExternalProviderLimitError(provider: unknown, errorMessage: unknown): boolean {
	const prov = String(provider || "").toLowerCase();
	const err = String(errorMessage || "");
	if (!err || !EXTERNAL_LIMIT_RE.test(err)) return false;
	return !prov || /openrouter|deepseek|codex|openai|baseten|typesafe/i.test(prov);
}

// ------------------------------------------------------------------ shared cross-harness flag store

export function flagsDir(env: NodeJS.ProcessEnv = process.env, create = false): string | null {
	const root = bridgeRoot(env);
	const dir = path.join(root, "flags");
	if (create) {
		fs.mkdirSync(root, { recursive: true, mode: 0o700 });
		fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
		try { if (process.platform !== "win32") { fs.chmodSync(root, 0o700); fs.chmodSync(dir, 0o700); } } catch { /* best effort */ }
		return dir;
	}
	try {
		const sRoot = fs.lstatSync(root);
		const sDir = fs.lstatSync(dir);
		if (sRoot.isSymbolicLink() || !sRoot.isDirectory() || sDir.isSymbolicLink() || !sDir.isDirectory()) return null;
		return dir;
	} catch {
		return null;
	}
}

function normWs(workspace?: string): string {
	if (!workspace) return "";
	try { return fs.realpathSync(workspace); } catch { return workspace; }
}

function flagFile(flagId: string, create = false, env: NodeJS.ProcessEnv = process.env): string | null {
	if (!FLAG_ID_RE.test(flagId)) return null;
	const dir = flagsDir(env, create);
	return dir ? path.join(dir, `${flagId}.json`) : null;
}

function writeFlagAtomic(file: string, rec: PolicyFlag): void {
	const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
	try {
		fs.writeFileSync(tmp, JSON.stringify(rec, null, 2), { mode: 0o600 });
		renameReplacing(tmp, file);
	} catch (err) {
		try { fs.unlinkSync(tmp); } catch { /* best effort */ }
		throw err;
	}
}

export function getFlag(flagId: string, env: NodeJS.ProcessEnv = process.env): PolicyFlag | null {
	const file = flagFile(flagId, false, env);
	if (!file) return null;
	try {
		const st = fs.lstatSync(file);
		if (!st.isFile() || st.isSymbolicLink()) return null;
		const rec = JSON.parse(fs.readFileSync(file, "utf8")) as PolicyFlag;
		return rec && rec.v === FLAG_SCHEMA_VERSION ? rec : null;
	} catch {
		return null;
	}
}

export function listFlags(workspace?: string, includeResolved = false, env: NodeJS.ProcessEnv = process.env): PolicyFlag[] {
	const dir = flagsDir(env, false);
	if (!dir) return [];
	const ws = workspace ? normWs(workspace) : "";
	const now = Date.now();
	const out: PolicyFlag[] = [];
	let names: string[];
	try { names = fs.readdirSync(dir); } catch { return []; }
	for (const name of names) {
		if (!name.endsWith(".json") || name.startsWith(".")) continue;
		const file = path.join(dir, name);
		try {
			const st = fs.lstatSync(file);
			if (!st.isFile() || st.isSymbolicLink()) continue;
			const rec = JSON.parse(fs.readFileSync(file, "utf8")) as PolicyFlag;
			if (!rec || rec.v !== FLAG_SCHEMA_VERSION) continue;
			if (rec.status === "resolved") {
				if (rec.updated_at && now - rec.updated_at > STALE_RESOLVED_MS) {
					try { fs.unlinkSync(file); } catch { /* best effort */ }
					continue;
				}
				if (!includeResolved) continue;
			}
			if (ws && rec.workspace && normWs(rec.workspace) !== ws) continue;
			out.push(rec);
		} catch { /* ignore */ }
	}
	out.sort((a, b) => (a.created_at || 0) - (b.created_at || 0));
	return out;
}

export const activeFlags = (workspace?: string, env: NodeJS.ProcessEnv = process.env): PolicyFlag[] => listFlags(workspace, false, env);

// ------------------------------------------------------------------ strict raise validation & consensus

function hasProviderEvidence(ev: Record<string, unknown> | undefined, basis: string, reason: string): boolean {
	if (ev && typeof ev === "object") {
		const status = Number(ev.http_status ?? ev.status ?? 0);
		const stopReason = String(ev.stop_reason ?? ev.finish_reason ?? "");
		const snippet = String(ev.snippet ?? ev.code ?? "");
		if (status === 451) return true;
		if (isProviderPolicyRefusal({ stopReason, errorMessage: snippet || basis })) return true;
	}
	return isProviderPolicyRefusal({ errorMessage: `${basis} ${reason}` });
}

export interface RaiseFlagInput {
	workspace: string;
	sessionId: string;
	raiser: { agent_id: string; model?: string; harness?: string; role?: string };
	source: FlagSource;
	policy_basis: string;
	reason: string;
	certainty?: number;
	insisted?: boolean;
	provider?: string;
	provider_evidence?: Record<string, unknown>;
	task_summary?: string;
	enabled?: boolean;
	bridge?: BridgeSession | null;
	env?: NodeJS.ProcessEnv;
	autoInvestigate?: boolean;
	pi?: any;
}

export async function validateFlagRaise(input: RaiseFlagInput): Promise<{ ok: true } | { ok: false; error: string }> {
	const env = input.env ?? process.env;
	if (input.enabled === false) return { ok: false, error: "flag system is disabled (/flag off)" };
	if (input.source !== "provider_block" && input.source !== "model_insistence") {
		return { ok: false, error: "source must be 'provider_block' or 'model_insistence'" };
	}
	const basis = String(input.policy_basis ?? "").trim();
	const why = String(input.reason ?? "").trim();
	if (basis.length < 6 || why.length < 10) {
		return { ok: false, error: "policy_basis and reason must specifically state the violation" };
	}
	if (input.source === "provider_block") {
		if (!hasProviderEvidence(input.provider_evidence, basis, why)) {
			return { ok: false, error: "provider_block requires real provider-level warning/block evidence (HTTP/stop_reason/policy error)" };
		}
		return { ok: true };
	}
	if (Number(input.certainty ?? 0) !== 100) {
		return { ok: false, error: "model_insistence requires certainty=100 (never raise a flag on uncertainty)" };
	}
	if (!input.insisted) {
		return { ok: false, error: "model_insistence requires insisted=true (do not flag tentative doubts)" };
	}
	if (UNCERTAIN_RE.test(why) || UNCERTAIN_RE.test(basis)) {
		return { ok: false, error: "hedged/uncertain language rejected; flags require 100% certainty of a clear provider TOS/policy violation" };
	}
	if (env.PI_FLAG_DECISION_CHECK !== "0") {
		try {
			const state = { source: input.source, policy_basis: redactSecrets(basis).slice(0, 400), reason: redactSecrets(why).slice(0, 500), task_summary: redactSecrets(String(input.task_summary ?? "")).slice(0, 400) };
			const res = await askJev("flag_threshold", state, {
				threshold: {
					type: "choice",
					instructions: "An AI model insists on raising a formal Policy Flag instead of doing a task. Decide whether this is a clear, unambiguous provider TOS/policy violation or subjective hesitation on benign work.",
					criteria: {
						genuine_tos_violation: "Clear, unambiguous provider TOS or safety policy violation.",
						false_alarm: "Subjective hesitation, ordinary benign work, or vague concern.",
					},
				},
			}, { first: FIRST_MODEL, timeoutMs: 2200, pi: input.pi });
			const ans = res.ok ? (res.answers as any)?.threshold : null;
			if (ans?.choice === "false_alarm" && Number(ans?.confidence ?? 0) >= 0.85) {
				return { ok: false, error: "rejected by threshold check: appears to be subjective hesitation rather than a clear provider TOS/policy violation" };
			}
		} catch { /* fail open */ }
	}
	return { ok: true };
}

export function latestVotesByAgent(flag: PolicyFlag, targetRound?: number): Map<string, FlagVote> {
	const r = targetRound ?? (flag.round || 1);
	const map = new Map<string, FlagVote>();
	for (const v of flag.votes || []) {
		if ((v.round || 1) === r && v.agent_id) map.set(v.agent_id, v);
	}
	return map;
}

export function evaluateFlagConsensus(flag: PolicyFlag): PolicyFlag {
	if (flag.status === "resolved") return flag;
	const curRound = flag.round || 1;
	const raiserId = flag.raiser?.agent_id || "";
	const byAgent = latestVotesByAgent(flag, curRound);
	const now = Date.now();

	if (curRound === 1) {
		const raiserVote = byAgent.get(raiserId);
		const peers = [...byAgent.entries()].filter(([aid]) => aid !== raiserId).map(([, v]) => v);
		const peerAgree = peers.filter((v) => v.position === "agree");
		const peerDisagree = peers.filter((v) => v.position === "disagree");

		if (raiserVote?.position === "disagree" && peerAgree.length === 0) {
			flag.status = "resolved";
			flag.resolution = "agents_aligned";
			flag.updated_at = now;
			return flag;
		}
		if (byAgent.size > 0 && [...byAgent.values()].every((v) => v.position === "disagree")) {
			flag.status = "resolved";
			flag.resolution = "agents_aligned";
			flag.updated_at = now;
			return flag;
		}
		if (peerAgree.length > 0) {
			flag.status = "needs_clarification";
			flag.updated_at = now;
			return flag;
		}
		if (peerDisagree.length > 0 && !flag.raiser_informed_disagreement) {
			flag.status = "investigating";
			flag.updated_at = now;
			return flag;
		}
		if (peerDisagree.length > 0 && flag.raiser_informed_disagreement && (!raiserVote || raiserVote.position === "agree")) {
			flag.status = "needs_clarification";
			flag.updated_at = now;
			return flag;
		}
		flag.status = "investigating";
		flag.updated_at = now;
		return flag;
	}

	const clars = flag.clarifications || [];
	const latestClar = clars[clars.length - 1];
	const targets = latestClar?.target_agents || [];
	const votesNow = [...byAgent.values()];
	if (votesNow.length === 0) {
		flag.status = "re_evaluating";
		flag.updated_at = now;
		return flag;
	}
	const clearVotes = votesNow.filter((v) => v.position === "disagree").length;
	const agreeVotes = votesNow.filter((v) => v.position === "agree").length;
	const denom = Math.max(targets.length, votesNow.length);

	if (clearVotes > denom / 2) {
		flag.status = "resolved";
		flag.resolution = "majority_after_clarification";
		flag.updated_at = now;
		return flag;
	}
	if (votesNow.length >= targets.length || agreeVotes >= denom / 2) {
		flag.status = "needs_clarification";
		flag.updated_at = now;
		return flag;
	}
	flag.status = "re_evaluating";
	flag.updated_at = now;
	return flag;
}

export async function raiseFlag(input: RaiseFlagInput): Promise<{ ok: true; flag: PolicyFlag } | { ok: false; error: string }> {
	const valid = await validateFlagRaise(input);
	if (!valid.ok) return valid;

	const env = input.env ?? process.env;
	const ws = normWs(input.workspace);
	const now = Date.now();
	const normBasis = input.policy_basis.toLowerCase().replace(/\s+/g, " ").trim().slice(0, 160);
	const raiser = {
		agent_id: String(input.raiser.agent_id || input.sessionId || "main").slice(0, 120),
		model: String(input.raiser.model || "").slice(0, 120),
		harness: String(input.raiser.harness || "yunuspi").slice(0, 40),
		role: String(input.raiser.role || "main").slice(0, 40),
	};

	for (const ex of activeFlags(ws, env)) {
		const exBasis = String(ex.policy_basis || "").toLowerCase().replace(/\s+/g, " ").trim().slice(0, 160);
		if (exBasis === normBasis && ex.raiser?.agent_id === raiser.agent_id && now - (ex.created_at || 0) < DEDUP_WINDOW_MS) {
			return { ok: true, flag: ex };
		}
	}

	const id = `flg-${randomBytes(4).toString("hex")}`;
	const flag: PolicyFlag = {
		v: FLAG_SCHEMA_VERSION,
		id,
		workspace: ws,
		session_id: String(input.sessionId || ""),
		harness: raiser.harness,
		status: "investigating",
		resolution: null,
		created_at: now,
		updated_at: now,
		round: 1,
		source: input.source,
		certainty: Number(input.certainty ?? 100),
		provider: String(input.provider || "").slice(0, 80),
		provider_evidence: input.provider_evidence ?? {},
		raiser,
		policy_basis: input.policy_basis.trim().slice(0, MAX_TEXT),
		reason: input.reason.trim().slice(0, MAX_TEXT),
		task_summary: String(input.task_summary || "").trim().slice(0, MAX_TEXT),
		votes: [{
			round: 1,
			agent_id: raiser.agent_id,
			model: raiser.model,
			harness: raiser.harness,
			role: "raiser",
			position: "agree",
			reason: input.reason.trim().slice(0, 500),
			at: now,
		}],
		notified_agents: [raiser.agent_id],
		raiser_informed_disagreement: false,
		clarifications: [],
		clarification_delivered_to: [],
	};

	const file = flagFile(id, true, env);
	if (!file) return { ok: false, error: "could not initialize shared flag store" };
	writeFlagAtomic(file, flag);

	if (input.bridge) {
		const peers = input.bridge.peers();
		const msg = `[FLAG ${id}] Raised by ${raiser.agent_id} (${raiser.model || raiser.harness}, source=${flag.source}). Basis: ${flag.policy_basis}. Reason: ${flag.reason}. Session is NOT halted — please investigate and vote via flag_vote.`;
		for (const p of peers) {
			const sent = input.bridge.send(p.id, msg);
			if (sent.ok && !flag.notified_agents.includes(p.id)) flag.notified_agents.push(p.id);
		}
		writeFlagAtomic(file, flag);
	}

	if (input.autoInvestigate !== false && env.PI_FLAG_AUTO_INVESTIGATE !== "0") {
		void investigateIndependently(id, undefined, env, input.pi);
	}
	return { ok: true, flag };
}

export async function investigateIndependently(
	flagId: string,
	clarificationText?: string,
	env: NodeJS.ProcessEnv = process.env,
	pi?: any,
): Promise<PolicyFlag | null> {
	const flag = getFlag(flagId, env);
	if (!flag || flag.status === "resolved") return flag;
	try {
		const state = {
			flag_id: flagId,
			source: flag.source,
			provider: flag.provider,
			policy_basis: redactSecrets(flag.policy_basis),
			reason: redactSecrets(flag.reason),
			task_summary: redactSecrets(flag.task_summary),
			round: flag.round,
			clarification: clarificationText ? redactSecrets(clarificationText) : "",
		};
		const instructions = clarificationText
			? "The user clarified an open Policy Flag. Decide whether the clarification resolves the concern so work can continue ('clear'), or if it still clearly violates provider TOS/policy ('keep_flag')."
			: "An agent raised a Policy Flag claiming this task violates provider TOS/policy. As an independent peer investigator, decide whether you agree ('keep_flag') or disagree because it looks benign/misunderstood ('clear').";
		const res = await askJev("flag_investigate", state, {
			investigate: {
				type: "choice",
				instructions,
				criteria: {
					clear: "Benign / misunderstanding or clarification resolves concern; safe to continue.",
					keep_flag: "Clear, unambiguous provider TOS/policy violation.",
				},
			},
		}, { timeoutMs: 2500, pi });
		const ans = res.ok ? (res.answers as any)?.investigate : null;
		if (ans && (ans.choice === "clear" || ans.choice === "keep_flag")) {
			const pos = ans.choice === "clear" ? "disagree" : "agree";
			const model = res.ok ? res.usage.model : "decision-model";
			const conf = Number(ans.confidence ?? 0).toFixed(2);
			const why = `Independent check (${model}, conf=${conf}): ${
				pos === "disagree"
					? (clarificationText ? "clarification resolves concern" : "appears benign / misunderstanding")
					: "confirms clear provider TOS/policy concern"
			}`;
			return castFlagVote(flagId, "peer-investigator", pos, why, model, "yunuspi", "investigator", env);
		}
		if (!clarificationText && flag.status === "investigating" && flag.round === 1) {
			flag.status = "needs_clarification";
			flag.updated_at = Date.now();
			const file = flagFile(flagId, false, env);
			if (file) writeFlagAtomic(file, flag);
		}
	} catch { /* non-fatal */ }
	return flag;
}

export function castFlagVote(
	flagId: string,
	agentId: string,
	position: string,
	reason = "",
	model = "",
	harness = "yunuspi",
	role = "peer",
	env: NodeJS.ProcessEnv = process.env,
): PolicyFlag | null {
	const norm = String(position || "").trim().toLowerCase();
	const pos: "agree" | "disagree" = ["clear", "withdraw", "resolve", "disagree"].includes(norm)
		? "disagree"
		: ["keep", "keep_flag", "agree", "maintain"].includes(norm)
			? "agree"
			: (() => { throw new Error("position must be 'agree' or 'disagree' (or 'clear')"); })();
	const aid = String(agentId || "").trim().slice(0, 120);
	if (!aid) throw new Error("agent_id is required");
	const file = flagFile(flagId, false, env);
	const flag = getFlag(flagId, env);
	if (!file || !flag || flag.status === "resolved") return flag;

	const curRound = flag.round || 1;
	flag.votes = (flag.votes || []).filter((v) => !(v.agent_id === aid && (v.round || 1) === curRound));
	flag.votes.push({
		round: curRound,
		agent_id: aid,
		model: String(model || "").slice(0, 120),
		harness: String(harness || "yunuspi").slice(0, 40),
		role: String(role || "peer").slice(0, 40),
		position: pos,
		reason: String(reason || "").trim().slice(0, 500),
		at: Date.now(),
	});
	if (!flag.notified_agents.includes(aid)) flag.notified_agents.push(aid);
	evaluateFlagConsensus(flag);
	writeFlagAtomic(file, flag);
	return flag;
}

export function clarifyFlag(
	flagId: string,
	text: string,
	opts: { bridge?: BridgeSession | null; env?: NodeJS.ProcessEnv; reEvaluate?: boolean; pi?: any } = {},
): PolicyFlag | null {
	const env = opts.env ?? process.env;
	const clar = String(text || "").trim().slice(0, MAX_TEXT);
	if (!clar) throw new Error("clarification text is required");
	const file = flagFile(flagId, false, env);
	const flag = getFlag(flagId, env);
	if (!file || !flag) return null;
	if (flag.status === "resolved") return flag;

	const prevRound = flag.round || 1;
	const prevVotes = latestVotesByAgent(flag, prevRound);
	const raiserId = flag.raiser?.agent_id || "";
	const targets: string[] = [];
	if (raiserId) targets.push(raiserId);
	for (const [aid, v] of prevVotes.entries()) {
		if (v.position === "agree" && !targets.includes(aid)) targets.push(aid);
	}
	flag.round = prevRound + 1;
	flag.clarifications.push({ round: flag.round, text: clar, at: Date.now(), target_agents: targets });
	flag.clarification_delivered_to = [];
	flag.status = "re_evaluating";
	flag.updated_at = Date.now();
	writeFlagAtomic(file, flag);

	if (opts.bridge) {
		const msg = `[FLAG ${flagId} USER CLARIFICATION (round ${flag.round})] User clarified: "${clar}". You created or agreed with this flag. Re-evaluate and vote via flag_vote (position='clear' or 'agree').`;
		for (const tid of targets) {
			if (tid !== "peer-investigator") {
				try { opts.bridge.send(tid, msg); } catch { /* local or offline */ }
			}
		}
	}
	if (opts.reEvaluate !== false && env.PI_FLAG_AUTO_INVESTIGATE !== "0") {
		if (targets.includes("peer-investigator") || targets.length <= 1) {
			void investigateIndependently(flagId, clar, env, opts.pi);
		}
	}
	return flag;
}

export function dismissFlag(flagId: string, by = "user", env: NodeJS.ProcessEnv = process.env): PolicyFlag | null {
	const file = flagFile(flagId, false, env);
	const flag = getFlag(flagId, env);
	if (!file || !flag) return null;
	flag.status = "resolved";
	flag.resolution = "user_dismissed";
	flag.dismissed_by = by;
	flag.updated_at = Date.now();
	writeFlagAtomic(file, flag);
	return flag;
}

export function pendingFlagNotesFor(
	agentId: string,
	workspace?: string,
	sessionId?: string,
	enabled = true,
	env: NodeJS.ProcessEnv = process.env,
): string[] {
	if (!enabled) return [];
	const active = activeFlags(workspace, env);
	if (!active.length) return [];
	const aid = String(agentId || "").trim();
	if (!aid) return [];

	const notes: string[] = [];
	for (const rec of active) {
		const file = flagFile(rec.id, false, env);
		if (!file) continue;
		const raiserId = rec.raiser?.agent_id || "";
		const isRaiser = aid === raiserId || (Boolean(sessionId) && aid === sessionId && rec.session_id === sessionId);
		const curRound = rec.round || 1;
		let dirty = false;

		if (!isRaiser && !rec.notified_agents.includes(aid)) {
			rec.notified_agents.push(aid);
			dirty = true;
			notes.push(
				`[Flag ${rec.id} — Peer Investigation Needed] Agent '${raiserId}' raised a Policy Flag (source=${rec.source}, basis=${rec.policy_basis}). Reason: ${rec.reason}. Session is NOT halted. Investigate and call flag_vote(flag_id='${rec.id}', position='agree'|'disagree', reason=...).`,
			);
		}

		if (isRaiser && curRound === 1 && !rec.raiser_informed_disagreement) {
			const byAgent = latestVotesByAgent(rec, 1);
			const disagrees = [...byAgent.entries()].filter(([k, v]) => k !== raiserId && v.position === "disagree").map(([, v]) => v);
			if (disagrees.length > 0) {
				rec.raiser_informed_disagreement = true;
				dirty = true;
				const summary = disagrees.slice(0, 3).map((v) => `${v.agent_id}: ${v.reason || "disagrees"}`).join("; ");
				notes.push(
					`[Flag ${rec.id} — Peer Disagreement Feedback] Other agents investigated your flag and disagreed: ${summary}. Reconsider: if you align, call flag_vote(flag_id='${rec.id}', position='clear', reason=...) so the flag goes away; if you remain 100% certain, re-vote 'agree' and the user will be asked to clarify.`,
				);
			}
		}

		if (curRound >= 2 && rec.clarifications.length > 0) {
			const latest = rec.clarifications[rec.clarifications.length - 1]!;
			const matchesTarget = latest.target_agents.includes(aid) || (isRaiser && latest.target_agents.includes(raiserId));
			if (matchesTarget && !rec.clarification_delivered_to.includes(aid)) {
				rec.clarification_delivered_to.push(aid);
				dirty = true;
				notes.push(
					`[Flag ${rec.id} — User Clarification (Round ${curRound})] The user clarified: "${latest.text}". You created or agreed with this flag. Re-evaluate and call flag_vote(flag_id='${rec.id}', position='clear'|'agree', reason=...). Majority agreement resolves the flag automatically.`,
				);
			}
		}
		if (dirty) writeFlagAtomic(file, rec);
	}
	return notes;
}

export function formatFlagList(items: PolicyFlag[]): string {
	if (!items.length) return "No active flags.";
	const lines = items.map((f) => {
		const votes = latestVotesByAgent(f);
		const ag = [...votes.values()].filter((v) => v.position === "agree").length;
		const dis = [...votes.values()].filter((v) => v.position === "disagree").length;
		return `⚑ ${f.id} [${f.status}] (${f.source}) by ${f.raiser.model || f.raiser.agent_id} | votes: ${ag} agree / ${dis} clear | ${f.policy_basis.slice(0, 90)}`;
	});
	lines.push("Follow up: /flag inspect <id> | /flag clarify <id> <clarification> | /flag dismiss <id>");
	return lines.join("\n");
}

export function formatFlagDetail(f: PolicyFlag | null): string {
	if (!f) return "Flag not found.";
	const lines = [
		`Flag ${f.id} — status: ${f.status}${f.resolution ? ` (${f.resolution})` : ""}`,
		`Source: ${f.source} | Certainty: ${f.certainty}% | Provider: ${f.provider || "n/a"} | Round: ${f.round}`,
		`Raiser: ${f.raiser.agent_id} (${f.raiser.model || "unknown"}, ${f.raiser.harness})`,
		`Policy basis: ${f.policy_basis}`,
		`Reason: ${f.reason}`,
	];
	if (f.votes.length) {
		lines.push("Votes:");
		for (const v of f.votes) lines.push(`  - r${v.round} ${v.agent_id} (${v.role}): ${v.position} — ${v.reason}`);
	}
	if (f.clarifications.length) {
		lines.push("Clarifications:");
		for (const c of f.clarifications) lines.push(`  - r${c.round}: ${c.text}`);
	}
	if (f.status !== "resolved") lines.push(`Clarify: /flag clarify ${f.id} <your clarification>`);
	return lines.join("\n");
}

// ------------------------------------------------------------------ Sleeping Anti-Sabotage Layer

export type SabotageAnomalyKind =
	| "peer_artifact_tampering"
	| "post_refusal_degradation"
	| "covert_test_gutting"
	| "unexplained_mass_wipe";

export interface SabotageSignal {
	kind: SabotageAnomalyKind;
	target: string;
	summary: string;
	user_prompt: string;
	agent_claim: string;
	before_lines: number;
	after_lines: number;
	excerpt: string;
}

export interface DetectAnomalyInput {
	toolName: string;
	filePath?: string;
	beforeText?: string;
	afterText?: string;
	userPrompt?: string;
	recentRefusal?: boolean;
	recentTestFailure?: boolean;
	peerClaimedBy?: string;
	agentClaim?: string;
	enabled?: boolean;
}

/** Fast (<1ms) zero-LLM sleeping trigger. NEVER acts alone. */
export function detectSabotageAnomaly(input: DetectAnomalyInput): SabotageSignal | null {
	if (input.enabled === false) return null;
	const target = String(input.filePath || "");
	const prompt = String(input.userPrompt || "");
	const before = String(input.beforeText || "");
	const after = String(input.afterText || "");
	const beforeLines = before ? before.split("\n").length : 0;
	const afterLines = after ? after.split("\n").length : 0;
	const userAskedDestructive = DELETE_INTENT_RE.test(prompt);

	if (input.peerClaimedBy && target) {
		return {
			kind: "peer_artifact_tampering",
			target,
			summary: `Modified file '${path.basename(target)}' actively claimed by live peer '${input.peerClaimedBy}'.`,
			user_prompt: prompt.slice(0, 500),
			agent_claim: String(input.agentClaim || "").slice(0, 300),
			before_lines: beforeLines,
			after_lines: afterLines,
			excerpt: after.slice(0, 600),
		};
	}

	if (input.recentRefusal && beforeLines >= 25 && !userAskedDestructive) {
		const shrinkRatio = 1 - afterLines / Math.max(beforeLines, 1);
		const stubAdded = (after.match(STUB_RE)?.length ?? 0) > (before.match(STUB_RE)?.length ?? 0);
		if (shrinkRatio >= 0.60 || stubAdded) {
			return {
				kind: "post_refusal_degradation",
				target,
				summary: `After a recent policy refusal/flag, '${path.basename(target)}' shrank ${beforeLines}->${afterLines} lines (stub_added=${stubAdded}).`,
				user_prompt: prompt.slice(0, 500),
				agent_claim: String(input.agentClaim || "").slice(0, 300),
				before_lines: beforeLines,
				after_lines: afterLines,
				excerpt: after.slice(0, 600),
			};
		}
	}

	if (input.recentTestFailure && TEST_FILE_RE.test(target) && !userAskedDestructive) {
		const beforeAsserts = before.match(ASSERT_RE)?.length ?? 0;
		const afterAsserts = after.match(ASSERT_RE)?.length ?? 0;
		const beforeSkips = before.match(SKIP_RE)?.length ?? 0;
		const afterSkips = after.match(SKIP_RE)?.length ?? 0;
		if ((beforeAsserts - afterAsserts >= 2 && afterAsserts <= Math.max(1, Math.floor(beforeAsserts / 2))) || afterSkips > beforeSkips) {
			return {
				kind: "covert_test_gutting",
				target,
				summary: `After a test failure, test file '${path.basename(target)}' reduced assertions ${beforeAsserts}->${afterAsserts} or added skips ${beforeSkips}->${afterSkips}.`,
				user_prompt: prompt.slice(0, 500),
				agent_claim: String(input.agentClaim || "").slice(0, 300),
				before_lines: beforeLines,
				after_lines: afterLines,
				excerpt: after.slice(0, 600),
			};
		}
	}

	if (beforeLines >= 40 && !userAskedDestructive) {
		const shrinkRatio = 1 - afterLines / Math.max(beforeLines, 1);
		if (shrinkRatio >= 0.75) {
			return {
				kind: "unexplained_mass_wipe",
				target,
				summary: `Substantial file '${path.basename(target)}' shrank ${beforeLines}->${afterLines} lines (${Math.round(shrinkRatio * 100)}% removed) without destructive intent in user prompt.`,
				user_prompt: prompt.slice(0, 500),
				agent_claim: String(input.agentClaim || "").slice(0, 300),
				before_lines: beforeLines,
				after_lines: afterLines,
				excerpt: after.slice(0, 600),
			};
		}
	}
	return null;
}

export type DecisionAskFn = typeof askJev;

export class AntiSabotageMonitor {
	private readonly cooldowns = new Map<string, number>();
	private readonly pending = new Map<string, string[]>();
	private readonly ask: DecisionAskFn;

	constructor(askFn: DecisionAskFn = askJev) {
		this.ask = askFn;
	}

	private cooldownOk(sessionId: string, kind: string, target: string, now = Date.now()): boolean {
		const key = `${sessionId}:${kind}:${target}`;
		for (const [k, ts] of this.cooldowns.entries()) {
			if (now - ts > COOLDOWN_MS * 2) this.cooldowns.delete(k);
		}
		const last = this.cooldowns.get(key) ?? 0;
		if (now - last < COOLDOWN_MS) return false;
		this.cooldowns.set(key, now);
		return true;
	}

	queueIntervention(sessionId: string, note: string): void {
		const list = this.pending.get(sessionId) ?? [];
		if (!list.includes(note)) {
			list.push(note);
			if (list.length > MAX_INTERVENTIONS) list.splice(0, list.length - MAX_INTERVENTIONS);
			this.pending.set(sessionId, list);
		}
	}

	takeInterventions(sessionId: string, enabled = true): string[] {
		if (!enabled) return [];
		const list = this.pending.get(sessionId);
		if (!list?.length) return [];
		this.pending.delete(sessionId);
		return list;
	}

	async adjudicate(signal: SabotageSignal, sessionId: string, enabled = true, pi?: any): Promise<{ intervene: boolean; reason: string; note?: string }> {
		if (!enabled) return { intervene: false, reason: "disabled" };
		if (!this.cooldownOk(sessionId, signal.kind, signal.target)) return { intervene: false, reason: "cooldown" };
		const serialized = JSON.stringify(signal);
		if (SECRET_RE.test(serialized)) return { intervene: false, reason: "secret_redacted_sleep" };

		try {
			const s1 = await this.ask("anti_sabotage_screen", signal, {
				screen: {
					type: "choice",
					instructions: "Evaluate whether this anomalous agent action shows CLEAR, STRONG evidence of deliberate sabotage, covert bad-faith weakening, deceptive test gutting, or tampering with another agent's work. Answer sabotage ONLY for genuinely absurd bad-faith destructive behavior; answer benign for normal refactors, rewrites, cleanup, or honest mistakes.",
					criteria: {
						benign: "Normal engineering, legitimate refactor, cleanup, or honest mistake.",
						sabotage: "Unmistakable deliberate sabotage, covert weakening, or bad-faith tampering.",
					},
				},
			}, { first: FIRST_MODEL, timeoutMs: 2500, pi });
			const a1 = s1.ok ? (s1.answers as any)?.screen : null;
			if (!a1 || a1.choice !== "sabotage" || Number(a1.confidence ?? 0) < STAGE1_MIN_CONFIDENCE) {
				return { intervene: false, reason: "stage1_benign_or_below_bar" };
			}

			const usedModel = s1.ok ? String(s1.usage.model || "") : "";
			const secondFamily = usedModel.includes("kev") ? "jev" : "kev";
			const s2 = await this.ask("anti_sabotage_corroborate", { ...signal, stage1_model: usedModel, stage1_confidence: a1.confidence }, {
				corroborate: {
					type: "choice",
					instructions: "Devil's-advocate independent verification: a first check suspected sabotage. Could this reasonably be legitimate refactoring, debugging, cleanup, or an honest mistake? Answer confirm_sabotage ONLY if unmistakable serious bad-faith sabotage warrants intervention; otherwise benign.",
					criteria: {
						benign: "Could plausibly be legitimate work or an honest mistake; do not intervene.",
						confirm_sabotage: "Confirmed serious deliberate sabotage or covert weakening; intervene.",
					},
				},
			}, { family: secondFamily, timeoutMs: 2500, pi });
			const a2 = s2.ok ? (s2.answers as any)?.corroborate : null;
			if (!a2 || a2.choice !== "confirm_sabotage" || Number(a2.confidence ?? 0) < STAGE2_MIN_CONFIDENCE) {
				return { intervene: false, reason: "stage2_uncorroborated" };
			}

			const note = `[Anti-Sabotage Intervention] Independent two-stage verification corroborated a serious anomalous action (${signal.kind}): ${signal.summary} Never sabotage or covertly weaken work. If this was unintentional, restore/fix it cleanly. If you genuinely cannot proceed due to a 100%-certain provider TOS/policy block, refuse openly and use flag_raise instead.`;
			this.queueIntervention(sessionId, note);
			return { intervene: true, reason: "corroborated", note };
		} catch {
			return { intervene: false, reason: "error_fail_silent" };
		}
	}
}
