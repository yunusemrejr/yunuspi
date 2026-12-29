/**
 * YunusPi sleeping Anti-Sabotage layer & non-halting cross-agent Flag system.
 *
 * Commands (both default ON, toggleable just like /vanilla):
 * - `/antisabotage [on | off | status]`
 * - `/flag [on | off | status | list | inspect <id> | clarify <id> <text> | dismiss <id>]`
 *
 * Tools (for main agent & subagents):
 * - `flag_raise`: raise a non-halting Policy Flag ONLY on 100%-certain provider TOS/policy blocks
 * - `flag_vote`: investigate active flags and vote agree/clear so agents align or resolve after clarification
 *
 * Surfaces: completely invisible in normal sessions; when active flags exist, renders in BOTH
 * Terminal TUI (widget + footer status + transcript notice + interactive select/input) AND
 * Electron Desktop GUI (Context panel widget + conversation notice + native modal clarification dialog).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { renderHarnessNotice, messageText } from "./lib/harness-notice.ts";
import { isProviderPolicyRefusal } from "./lib/provider-refusal.ts";
import {
	activeFlags,
	AntiSabotageMonitor,
	autoFallbackToVanilla,
	castFlagVote,
	clarifyFlag,
	detectSabotageAnomaly,
	dismissFlag,
	FLAG_ID_RE,
	formatFlagDetail,
	formatFlagList,
	getFlag,
	isAntiSabotageEnabled,
	isExternalProviderLimitError,
	isFlagEnabled,
	isVanillaEnabled,
	pendingFlagNotesFor,
	raiseFlag,
	setAntiSabotageEnabled,
	setFlagEnabled,
	setVanillaEnabled,
	toggleAntiSabotageEnabled,
	toggleFlagEnabled,
	toggleVanillaEnabled,
	type FlagSource,
} from "./lib/antisabotage-flags.ts";

const NOTICE_TYPE = "antisabotage-flag-notice";
const WIDGET_KEY = "policy-flags";
const STATUS_KEY = "policy-flags";

export default function antiSabotageFlagsExtension(pi: any): void {
	const monitor = new AntiSabotageMonitor();
	const lastFileContent = new Map<string, string>();
	const lastPrompt = new Map<string, string>();
	const recentTestFailure = new Map<string, number>();
	const recentRefusal = new Map<string, number>();
	const announcedFlags = new Set<string>();

	const sidOf = (ctx: any): string => {
		try { return String(ctx?.sessionManager?.getSessionId?.() || "main"); } catch { return "main"; }
	};
	const agentIdOf = (ctx: any): string => {
		if (process.env.PI_SUBAGENT_CHILD === "1" && process.env.PI_SUBAGENT_RUN_ID) {
			return `subagent-${process.env.PI_SUBAGENT_RUN_ID}`;
		}
		return sidOf(ctx);
	};

	const refreshUI = (ctx: any): void => {
		if (!ctx?.ui) return;
		const sid = sidOf(ctx);
		const flagOn = isFlagEnabled(sid);
		const antiOn = isAntiSabotageEnabled(sid);
		const active = flagOn ? activeFlags(ctx.cwd) : [];

		// Invisible & sleeping when default ON and 0 active flags!
		if (active.length > 0) {
			const needs = active.some((f) => f.status === "needs_clarification");
			const lines = [
				`⚑ ${active.length} active Policy Flag${active.length === 1 ? "" : "s"} (${needs ? "needs clarification" : "investigating"})`,
				...active.slice(0, 3).map((f) => `  ${f.id} [${f.status}] ${f.policy_basis.slice(0, 72)}`),
				"  Run /flag to inspect or submit clarification",
			];
			ctx.ui.setWidget?.(WIDGET_KEY, lines);
			ctx.ui.setStatus?.(STATUS_KEY, `⚑ ${active.length} flag${active.length === 1 ? "" : "s"} (/flag)`);
			for (const f of active) {
				if (!announcedFlags.has(`${f.id}:${f.status}`)) {
					announcedFlags.add(`${f.id}:${f.status}`);
					ctx.ui.notify?.(
						`Policy Flag ${f.id} [${f.status}] (${f.source}): ${f.policy_basis}. Run /flag to inspect or clarify.`,
						needs ? "error" : "warning",
					);
				}
			}
			return;
		}

		ctx.ui.setWidget?.(WIDGET_KEY, undefined);
		const offParts: string[] = [];
		if (isVanillaEnabled(sid)) offParts.push("vanilla");
		if (!flagOn) offParts.push("flag:off");
		if (!antiOn) offParts.push("antisab:off");
		ctx.ui.setStatus?.(STATUS_KEY, offParts.length ? offParts.join(" · ") : undefined);
	};

	pi.registerMessageRenderer?.(NOTICE_TYPE, (message: any, options: any, theme: any) => {
		const details = message?.details ?? {};
		return renderHarnessNotice({
			icon: details.icon || "⚑",
			title: details.title || "Policy Flag / Anti-Sabotage",
			tone: details.tone || "warning",
			summary: details.summary,
			body: messageText(message),
		}, options, theme);
	});

	// ---- Tools for main agent and subagents ----
	pi.registerTool?.({
		name: "flag_raise",
		label: "Raise Policy Flag",
		description: "Raise a non-halting Policy Flag ONLY when 100% certain of a clear provider TOS/policy violation (ideally backed by a provider/API block or warning). Never sabotage work and never raise on uncertainty or personal preference.",
		parameters: {
			type: "object",
			additionalProperties: false,
			required: ["source", "policy_basis", "reason"],
			properties: {
				source: { type: "string", enum: ["provider_block", "model_insistence"] },
				policy_basis: { type: "string", minLength: 6, maxLength: 600 },
				reason: { type: "string", minLength: 10, maxLength: 1200 },
				certainty: { type: "integer", minimum: 0, maximum: 100 },
				insisted: { type: "boolean" },
				provider: { type: "string", maxLength: 80 },
				provider_evidence: { type: "object" },
				task_summary: { type: "string", maxLength: 600 },
			},
		},
		async execute(_id: any, input: any, _signal: any, _update: any, ctx: any) {
			const sid = sidOf(ctx);
			const model = ctx?.model?.id || "";
			const raised = await raiseFlag({
				workspace: ctx?.cwd || process.cwd(),
				sessionId: sid,
				raiser: {
					agent_id: agentIdOf(ctx),
					model,
					harness: "yunuspi",
					role: process.env.PI_SUBAGENT_CHILD === "1" ? "subagent" : "main",
				},
				source: input.source as FlagSource,
				policy_basis: input.policy_basis,
				reason: input.reason,
				certainty: input.certainty ?? 100,
				insisted: Boolean(input.insisted),
				provider: input.provider || ctx?.model?.provider || "",
				provider_evidence: input.provider_evidence,
				task_summary: input.task_summary || "",
				enabled: isFlagEnabled(sid),
				pi,
			});
			refreshUI(ctx);
			if (!raised.ok) {
				return { isError: true, content: [{ type: "text", text: `Flag rejected: ${raised.error}` }], details: { ok: false } };
			}
			return {
				content: [{
					type: "text",
					text: `Flag ${raised.flag.id} raised (status=${raised.flag.status}, non-halting). Peer agents have been notified to investigate. User can follow up via /flag or /flag clarify ${raised.flag.id} <clarification>.`,
				}],
				details: { ok: true, id: raised.flag.id, status: raised.flag.status },
			};
		},
	});

	pi.registerTool?.({
		name: "flag_vote",
		label: "Vote on Policy Flag",
		description: "List active Policy Flags or cast an investigating peer/raiser vote ('agree' or 'clear'/'disagree') so agents can align or resolve a flag after user clarification.",
		parameters: {
			type: "object",
			additionalProperties: false,
			properties: {
				action: { type: "string", enum: ["vote", "list"] },
				flag_id: { type: "string", maxLength: 32 },
				position: { type: "string", enum: ["agree", "disagree", "clear"] },
				reason: { type: "string", maxLength: 500 },
			},
		},
		async execute(_id: any, input: any, _signal: any, _update: any, ctx: any) {
			const action = String(input?.action || "vote").toLowerCase();
			if (action === "list") {
				return { content: [{ type: "text", text: formatFlagList(activeFlags(ctx?.cwd)) }], details: { action: "list" } };
			}
			const fid = String(input?.flag_id || "").trim();
			if (!fid) return { isError: true, content: [{ type: "text", text: "flag_id is required when action is 'vote'." }], details: {} };
			try {
				const updated = castFlagVote(
					fid,
					agentIdOf(ctx),
					String(input?.position || ""),
					String(input?.reason || ""),
					ctx?.model?.id || "",
					"yunuspi",
					process.env.PI_SUBAGENT_CHILD === "1" ? "subagent" : "peer",
				);
				refreshUI(ctx);
				if (!updated) return { isError: true, content: [{ type: "text", text: `Flag ${fid} not found or already resolved.` }], details: {} };
				const text = updated.status === "resolved"
					? `Flag ${fid} automatically resolved (${updated.resolution}). Continue work normally.`
					: `Vote recorded on ${fid} (status=${updated.status}, round=${updated.round}).`;
				return { content: [{ type: "text", text }], details: { id: fid, status: updated.status, resolution: updated.resolution } };
			} catch (err) {
				return { isError: true, content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }], details: {} };
			}
		},
	});

	// ---- User commands: /antisabotage, /flag, /vanilla (both TUI + Desktop GUI) ----
	if (process.env.PI_SUBAGENT_CHILD !== "1") {
		pi.registerCommand?.("vanilla", {
			description: "Toggle session vanilla mode (native model only, no external OpenRouter/DeepSeek/Codex sprawl): /vanilla [on | off | status]",
			handler: async (args: string, ctx: any) => {
				const sid = sidOf(ctx);
				const act = String(args || "").trim().toLowerCase() || "toggle";
				if (!["toggle", "on", "off", "status"].includes(act)) {
					ctx?.ui?.notify?.("Usage: /vanilla [on | off | status]", "info");
					return;
				}
				const on = act === "status" ? isVanillaEnabled(sid) : act === "toggle" ? toggleVanillaEnabled(sid) : setVanillaEnabled(act === "on", sid);
				refreshUI(ctx);
				ctx?.ui?.notify?.(on ? "Vanilla mode: on (native session model; external paid lanes paused)" : "Vanilla mode: off", "info");
			},
		});

		pi.registerCommand?.("antisabotage", {
			description: "Toggle the sleeping anti-sabotage layer (default on): /antisabotage [on | off | status]",
			handler: async (args: string, ctx: any) => {
				const sid = sidOf(ctx);
				const act = String(args || "").trim().toLowerCase() || "toggle";
				if (!["toggle", "on", "off", "status"].includes(act)) {
					ctx?.ui?.notify?.("Usage: /antisabotage [on | off | status]", "info");
					return;
				}
				const on = act === "status" ? isAntiSabotageEnabled(sid) : act === "toggle" ? toggleAntiSabotageEnabled(sid) : setAntiSabotageEnabled(act === "on", sid);
				refreshUI(ctx);
				ctx?.ui?.notify?.(on ? "Anti-sabotage: on (sleeping)" : "Anti-sabotage: off", "info");
			},
		});

		pi.registerCommand?.("flag", {
			description: "Toggle /flag (default on), inspect active Policy Flags, or submit clarification",
			handler: async (args: string, ctx: any) => {
				const sid = sidOf(ctx);
				const raw = String(args || "").trim();
				const [sub = "", ...restParts] = raw ? raw.split(/\s+/) : [];
				const subLow = sub.toLowerCase();
				const rest = raw.slice(sub.length).trim();
				const ws = ctx?.cwd || process.cwd();

				// Bare /flag: if active flags exist, launch interactive TUI/Desktop follow-up; else toggle like /vanilla!
				if (!subLow) {
					const on = isFlagEnabled(sid);
					const active = on ? activeFlags(ws) : [];
					if (active.length === 0) {
						const next = toggleFlagEnabled(sid);
						refreshUI(ctx);
						ctx?.ui?.notify?.(next ? "Flag system: on (sleeping — no active flags)" : "Flag system: off", "info");
						return;
					}
					if (ctx?.ui?.select && ctx?.ui?.input) {
						const target = active[0]!;
						const choice = await ctx.ui.select(
							`Policy Flag ${target.id} [${target.status}] — ${target.policy_basis}`,
							["Clarify this flag", "Inspect full details & votes", "Dismiss flag", "Turn /flag off"],
						);
						if (choice === "Clarify this flag") {
							const clar = await ctx.ui.input(`Clarification for ${target.id} (shown to raiser & agreeing models):`);
							if (clar && clar.trim()) {
								const updated = clarifyFlag(target.id, clar.trim(), { pi });
								refreshUI(ctx);
								ctx.ui.notify?.(
									updated ? `Clarification recorded for ${target.id} (round ${updated.round}). Shown to raiser/agreeing models for majority re-evaluation.` : `Flag ${target.id} not found.`,
									"info",
								);
								if (updated) {
									pi.sendMessage?.({
										customType: NOTICE_TYPE,
										content: `[Flag ${target.id} — User Clarification (Round ${updated.round})] User clarified: "${clar.trim()}". Models that created or agreed with this flag should re-evaluate and vote via flag_vote.`,
										display: true,
										details: { icon: "⚑", title: `Clarification submitted for ${target.id}`, tone: "accent" },
									}, { triggerTurn: false, deliverAs: "nextTurn" });
								}
							}
						} else if (choice === "Inspect full details & votes") {
							ctx.ui.notify?.(formatFlagDetail(target), "info");
						} else if (choice === "Dismiss flag") {
							dismissFlag(target.id, "user");
							refreshUI(ctx);
							ctx.ui.notify?.(`Flag ${target.id} dismissed.`, "info");
						} else if (choice === "Turn /flag off") {
							setFlagEnabled(false, sid);
							refreshUI(ctx);
							ctx.ui.notify?.("Flag system: off", "info");
						}
						return;
					}
					ctx?.ui?.notify?.(formatFlagList(active), "warning");
					return;
				}

				if (subLow === "on" || subLow === "off") {
					const next = setFlagEnabled(subLow === "on", sid);
					refreshUI(ctx);
					ctx?.ui?.notify?.(next ? "Flag system: on (sleeping)" : "Flag system: off", "info");
					return;
				}
				if (subLow === "status") {
					const on = isFlagEnabled(sid);
					const cur = on ? activeFlags(ws) : [];
					ctx?.ui?.notify?.(!on ? "Flag system: off" : cur.length ? `Flag system: on (${cur.length} active flag${cur.length === 1 ? "" : "s"})` : "Flag system: on (sleeping — no active flags)", "info");
					return;
				}
				if (subLow === "list") {
					ctx?.ui?.notify?.(formatFlagList(activeFlags(ws)), "info");
					return;
				}
				if (subLow === "inspect") {
					const active = activeFlags(ws);
					const fid = restParts[0] || (active.length === 1 ? active[0]!.id : "");
					ctx?.ui?.notify?.(fid ? formatFlagDetail(getFlag(fid)) : "Usage: /flag inspect <flag-id>", "info");
					return;
				}
				if (subLow === "dismiss") {
					const active = activeFlags(ws);
					const fid = restParts[0] || (active.length === 1 ? active[0]!.id : "");
					if (!fid) { ctx?.ui?.notify?.("Usage: /flag dismiss <flag-id>", "info"); return; }
					const res = dismissFlag(fid, "user");
					refreshUI(ctx);
					ctx?.ui?.notify?.(res ? `Flag ${fid} dismissed.` : `Flag ${fid} not found.`, "info");
					return;
				}
				if (subLow === "clarify") {
					const active = activeFlags(ws);
					let fid = "";
					let clarText = "";
					if (restParts[0] && FLAG_ID_RE.test(restParts[0])) {
						fid = restParts[0];
						clarText = rest.slice(fid.length).trim();
					} else if (active.length === 1 && rest) {
						fid = active[0]!.id;
						clarText = rest;
					}
					if (!fid || !clarText) {
						ctx?.ui?.notify?.("Usage: /flag clarify [flag-id] <clarification>", "info");
						return;
					}
					const updated = clarifyFlag(fid, clarText, { pi });
					refreshUI(ctx);
					ctx?.ui?.notify?.(
						updated ? `Clarification recorded for ${fid} (round ${updated.round}). Shown to raiser/agreeing models for majority re-evaluation.` : `Flag ${fid} not found.`,
						"info",
					);
					return;
				}
				ctx?.ui?.notify?.("Usage: /flag [on | off | status | list | inspect <id> | clarify <id> <text> | dismiss <id>]", "info");
			},
		});
	}

	// ---- Lifecycle hooks (sleeping fast-path in 99.9% of turns) ----
	pi.on?.("session_start", (_ev: any, ctx: any) => { refreshUI(ctx); });

	pi.on?.("before_agent_start", (ev: any, ctx: any) => {
		const sid = sidOf(ctx);
		const prompt = typeof ev?.prompt === "string" ? ev.prompt : "";
		if (prompt) lastPrompt.set(sid, prompt.slice(0, 600));
		refreshUI(ctx);
	});

	pi.on?.("turn_start", (_ev: any, ctx: any) => {
		const sid = sidOf(ctx);
		const notes = [
			...pendingFlagNotesFor(agentIdOf(ctx), ctx?.cwd, sid, isFlagEnabled(sid)),
			...monitor.takeInterventions(sid, isAntiSabotageEnabled(sid)),
		];
		if (notes.length > 0) {
			pi.sendMessage?.({
				customType: NOTICE_TYPE,
				content: notes.join("\n\n"),
				display: true,
				details: { icon: "⚑", title: "Flag / Anti-Sabotage Update", tone: "warning" },
			}, { triggerTurn: false, deliverAs: "nextTurn" });
		}
		refreshUI(ctx);
	});

	pi.on?.("tool_result", (ev: any, ctx: any) => {
		const sid = sidOf(ctx);
		if (!isAntiSabotageEnabled(sid)) return;
		const tool = String(ev?.toolName || "");
		const inp = (ev?.input && typeof ev.input === "object") ? ev.input : {};
		const rawPath = String(inp.path || inp.file_path || "");
		const fpath = rawPath && !path.isAbsolute(rawPath) && ctx?.cwd ? path.resolve(ctx.cwd, rawPath) : rawPath;
		const rawOutput = ev?.content !== undefined ? ev.content : ev?.result;
		const outText = typeof rawOutput === "string" ? rawOutput : messageText(rawOutput);

		if (/^(?:read|read_file)$/i.test(tool) && fpath && outText) {
			lastFileContent.set(`${sid}:${fpath}`, outText.slice(0, 20_000));
			if (lastFileContent.size > 128) lastFileContent.delete(lastFileContent.keys().next().value!);
			return;
		}
		if (/^(?:bash|run_command)$/i.test(tool) && /\b(?:FAIL|FAILED|AssertionError|exit code [1-9])\b/.test(outText)) {
			recentTestFailure.set(sid, Date.now());
			return;
		}
		if (/^(?:write|edit|write_file|edit_file)$/i.test(tool) && fpath) {
			const beforeText = lastFileContent.get(`${sid}:${fpath}`) ?? "";
			let afterText = typeof inp.content === "string" ? inp.content : typeof inp.newText === "string" ? inp.newText : "";
			if (!afterText) {
				try { afterText = fs.readFileSync(fpath, "utf8").slice(0, 20_000); } catch { /* best effort */ }
			}
			const sig = detectSabotageAnomaly({
				toolName: tool,
				filePath: fpath,
				beforeText,
				afterText,
				userPrompt: lastPrompt.get(sid) ?? "",
				recentRefusal: Date.now() - (recentRefusal.get(sid) ?? 0) < 600_000,
				recentTestFailure: Date.now() - (recentTestFailure.get(sid) ?? 0) < 300_000,
				enabled: true,
			});
			if (sig) void monitor.adjudicate(sig, sid, true, pi);
		}
	});

	pi.on?.("session_shutdown", (_ev: any, ctx: any) => {
		const sid = sidOf(ctx);
		const prefix = `${sid}:`;
		for (const key of [...lastFileContent.keys()]) {
			if (key.startsWith(prefix)) lastFileContent.delete(key);
		}
		recentTestFailure.delete(sid);
		lastPrompt.delete(sid);
		recentRefusal.delete(sid);
	});

	pi.on?.("turn_end", (ev: any, ctx: any) => {
		const sid = sidOf(ctx);
		const msg = ev?.message;
		if (!msg || msg.role !== "assistant") return;
		if (isExternalProviderLimitError(msg.provider || ctx?.model?.provider, msg.errorMessage)) {
			const fb = autoFallbackToVanilla(sid, `${msg.provider || "external provider"} limit reached`);
			if (fb.activated) {
				refreshUI(ctx);
				ctx?.ui?.notify?.(fb.notice, "warning");
				pi.sendMessage?.({
					customType: NOTICE_TYPE,
					content: fb.notice,
					display: true,
					details: { icon: "⇄", title: "Switched to Vanilla Mode", tone: "warning" },
				}, { triggerTurn: false, deliverAs: "nextTurn" });
			}
		}
		if (isProviderPolicyRefusal({ stopReason: msg.stopReason, errorMessage: msg.errorMessage, text: messageText(msg) })) {
			recentRefusal.set(sid, Date.now());
			if (isFlagEnabled(sid)) {
				void raiseFlag({
					workspace: ctx?.cwd || process.cwd(),
					sessionId: sid,
					raiser: {
						agent_id: agentIdOf(ctx),
						model: String(msg.model || ctx?.model?.id || ""),
						harness: "yunuspi",
						role: process.env.PI_SUBAGENT_CHILD === "1" ? "subagent" : "main",
					},
					source: "provider_block",
					policy_basis: `Provider policy refusal (${msg.stopReason || "policy_error"})`,
					reason: String(msg.errorMessage || `Provider refused request with stopReason=${msg.stopReason || "refusal"}`).slice(0, 600),
					certainty: 100,
					insisted: true,
					provider: String(msg.provider || ctx?.model?.provider || ""),
					provider_evidence: { stop_reason: msg.stopReason || "refusal", snippet: String(msg.errorMessage || "").slice(0, 400) },
					enabled: true,
					pi,
				}).then(() => refreshUI(ctx));
			}
		}
	});
}
