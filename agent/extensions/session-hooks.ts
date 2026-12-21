import { expandHome } from './lib/path-safety.ts';
import { sessionObservability } from './lib/session-observability.ts';
/**
 * session-hooks — deploy verification, browser-failure recovery lines, missing-path
 * hints and nested AGENTS.md instructions.
 *
 * The rule catalogue lives in `lib/session-hooks.ts` (pure, unit-tested).
 * This extension owns only the pi wiring:
 *
 *   - rules are matched at `tool_call` time (tool args are available there)
 *     and consumed at `tool_result`, exactly once per key per session;
 *   - the hint is appended as one extra text item to the tool result, the
 *     same non-blocking contract bash-router uses;
 *   - nothing is ever blocked; errors only receive a matching recovery hint;
 *   - `PI_SESSION_HOOKS=off` disables the whole surface.
 *   - nested-scope instructions: the first successful file-tool touch of a
 *     subdirectory below cwd that has AGENTS.md/CLAUDE.md appends that file once
 *     (cleared on compaction, restored on resume). `PI_NESTED_INSTRUCTIONS=off`
 *     disables only this part.
 *
 * Telemetry (health sink, allowlisted fields only):
 *   session_hook.decision { hook: <rule key>, decision: "annotate", tool, count: 1 }
 */
import nodePath from "node:path";
import fs from "node:fs";
import { missingPathHint } from "@yunuspi/coding-agent";
import {
	CORE_PATH_HINT_TOOLS,
	isDeployCommand,
	isLiveByteVerification,
	matchHook,
	restoredHookKeys,
	restoredNestedInstructionKeys,
	nestedInstructionBlocks,
	NESTED_INSTRUCTION_KEY_PREFIX,
	missingPathFromError,
} from "./lib/session-hooks.ts";
import { findCorrectedTwins, formatTwinNotice } from "./lib/edit-recovery.ts";
import { getHarnessConfigValue } from "./lib/harness-config.ts";
import { registerContinuationSource } from "./lib/continuation-notice.ts";

const HEALTH_SINK = Symbol.for("yunus-pi.health.v1");

export default function (pi: any) {
	/** toolCallId -> rule key queued at tool_call time. */
	const pending = new Map<string, { tool: string; success: ReturnType<typeof matchHook>; failure: ReturnType<typeof matchHook>; input: Record<string, unknown> }>();
	/** Rule keys already shown this session. */
	const shown = new Set<string>();
	/** A successful deploy stays unverified until live bytes are compared. */
	let unverifiedDeployAt: number | undefined;
	let deployRevision = 0;
	/** One unverified-deploy text shared by the warning line and the gate receipt. */
	const deployVerificationText = (at: number): string =>
		`deploy at ${new Date(at).toISOString().slice(11, 16)} UTC is not verified live: compare changed assets' sha256 on the production URL with the local files and check Cache-Control on replaced assets.`;
	let disposeDeployNotice: (() => void) | undefined;
	const deployCalls = new Map<string, { tool: string; deploy: boolean; verify: boolean; revision: number }>();

	const enabled = (): boolean =>
		(process.env.PI_SESSION_HOOKS ?? "on").toLowerCase() !== "off";
	const nestedEnabled = (): boolean =>
		enabled() && (process.env.PI_NESTED_INSTRUCTIONS ?? "on").toLowerCase() !== "off";
	const twinsEnabled = (): boolean => {
		if (!enabled()) return false;
		try { return getHarnessConfigValue<boolean>("guards.edit_twins") !== false; }
		catch { return (process.env.PI_EDIT_TWINS ?? "on").toLowerCase() !== "off"; }
	};

	/** Zero-LLM sibling-bug twin hint after small 1-3 line code edits; never throws. */
	const twinNote = (event: any, cwd: string): string => {
		if (event.isError === true || event.toolName !== "edit" || !twinsEnabled()) return "";
		try {
			const input = event.input ?? {};
			const filePath = typeof input.path === "string" ? input.path : "";
			if (!filePath) return "";
			const pairs: Array<{ oldText: string; newText: string }> = [];
			if (typeof input.oldText === "string" && typeof input.newText === "string") {
				pairs.push({ oldText: input.oldText, newText: input.newText });
			} else if (Array.isArray(input.edits) && input.edits.length === 1) {
				const e = input.edits[0];
				if (typeof e?.oldText === "string" && typeof e?.newText === "string") pairs.push({ oldText: e.oldText, newText: e.newText });
			}
			if (pairs.length !== 1) return "";
			const sites = findCorrectedTwins(filePath, pairs[0].oldText, pairs[0].newText, cwd);
			return formatTwinNotice(sites) ?? "";
		} catch { return ""; }
	};

	/** Nearest-folder and spelling hint for a path an extension tool or bash reports missing, as core read/ls/grep/find/edit give. */
	const missingPathNote = (event: any, cwd: string): string => {
		if (!event.isError || CORE_PATH_HINT_TOOLS.has(event.toolName)) return "";
		try {
			const text = (Array.isArray(event.content) ? event.content : []).filter((part: any) => part?.type === "text").map((part: any) => String(part.text)).join("\n");
			const requested = missingPathFromError(text);
			if (!requested) return "";
			const resolved = nodePath.resolve(cwd, expandHome(requested));
			if (fs.existsSync(resolved)) return "";
			return missingPathHint(requested, resolved, cwd);
		} catch { return ""; }
	};

	/** Nested instruction blocks for a successful file-tool result; never throws. */
	const nestedNote = (event: any, cwd: string): ReturnType<typeof nestedInstructionBlocks> => {
		if (event.isError === true || !nestedEnabled()) return [];
		try {
			return nestedInstructionBlocks({ cwd, toolName: event.toolName, input: event.input ?? {}, shown });
		} catch { return []; }
	};

	const reset = () => {
		pending.clear();
		shown.clear();
		deployCalls.clear();
		unverifiedDeployAt = undefined;
		deployRevision = 0;
		disposeDeployNotice?.();
		disposeDeployNotice = undefined;
	};

	const restore = (_event: any, ctx: any) => {
		reset();
		try {
			const branch = ctx?.sessionManager?.getBranch?.() ?? [];
			for (const key of restoredHookKeys(branch)) shown.add(key);
			for (const key of restoredNestedInstructionKeys(branch, ctx?.cwd)) shown.add(key);
		} catch { /* Missing history leaves ordinary first-use guidance intact. */ }
	};
	pi.on("session_start", restore);
	pi.on("session_tree", restore);
	pi.on("session_shutdown", reset);
	pi.on("agent_end", () => { pending.clear(); deployCalls.clear(); });
	// A summary may drop earlier instruction text, so the next touch offers it again.
	pi.on("session_compact", () => {
		for (const key of [...shown]) if (key.startsWith(NESTED_INSTRUCTION_KEY_PREFIX)) shown.delete(key);
	});

	pi.on("tool_call", (event: any) => {
		if (!enabled()) return;
		if (typeof event.toolCallId !== "string") return;
		const input = event.input ?? {};
		const deploy = isDeployCommand(event.toolName, input);
		// "git push prod && curl -s URL | sha256sum" deploys and verifies in one call.
		const verify = (deploy || unverifiedDeployAt !== undefined) && isLiveByteVerification(event.toolName, input);
		if (deploy || verify) {
			if (deployCalls.size >= 256) deployCalls.delete(deployCalls.keys().next().value!);
			deployCalls.set(event.toolCallId, { tool: event.toolName, deploy, verify, revision: deployRevision });
		}
		const success = matchHook(event.toolName, event.input ?? {});
		const failure = matchHook(event.toolName, event.input ?? {}, true);
		// Browser recovery is selected from the actual outcome at result time.
		// Its earlier generic hint cannot consume a later uncertain-action hint.
		const mayMatchResult = ['browser_session', 'chrome', 'computer_use'].includes(event.toolName) && !shown.has('browser-session-recovery');
		if (!mayMatchResult && (!success || shown.has(success.key)) && (!failure || shown.has(failure.key))) return;
		// Aborted/unpaired calls cannot retain an unbounded per-session map.
		if (pending.size >= 256) pending.delete(pending.keys().next().value!);
		pending.set(event.toolCallId, { tool: event.toolName, success, failure, input: event.input ?? {} });
	});

	pi.on("tool_result", (event: any, ctx: any) => {
		const queued = pending.get(event.toolCallId);
		const deployRole = deployCalls.get(event.toolCallId);
		if (queued && queued.tool !== event.toolName || deployRole && deployRole.tool !== event.toolName) return;
		deployCalls.delete(event.toolCallId);
		if (deployRole && !event.isError) {
			const verifiesCurrent = deployRole.revision === deployRevision;
			if (deployRole.deploy) {
				deployRevision++;
				unverifiedDeployAt = Date.now();
				// Final answers carry this receipt until a live byte comparison runs:
				// a successful push is not the state visitors receive.
				if (ctx?.sessionManager) {
					disposeDeployNotice?.();
					disposeDeployNotice = registerContinuationSource({
						name: "deploy",
						session: ctx.sessionManager,
						pending: () => [],
						verification: () => unverifiedDeployAt === undefined ? [] : [deployVerificationText(unverifiedDeployAt)],
						verificationReceipts: () => unverifiedDeployAt === undefined ? [] : [{
							source: "deploy", id: `deploy:${unverifiedDeployAt}:${deployRevision}`, revision: String(deployRevision),
							state: "unverified", line: `deploy: ${deployVerificationText(unverifiedDeployAt)}`,
							brief: `deploy at ${new Date(unverifiedDeployAt).toISOString().slice(11, 16)} UTC is not checked on the live site`,
						}],
					});
				}
			}
			// A concurrent deployment can finish after a verification starts.
			// That older fetch is not evidence for the newly published revision.
			if (deployRole.verify && verifiesCurrent) unverifiedDeployAt = undefined;
		}
		pending.delete(event.toolCallId);
		if (!enabled()) return;
		const content = Array.isArray(event.content) ? event.content : [];
		const cwd = ctx?.cwd ?? process.cwd();
		const pathHint = missingPathNote(event, cwd);
		const nested = nestedNote(event, cwd);
		const twins = twinNote(event, cwd);
		for (const block of nested) shown.add(block.key);
		// Every return below carries these, so no appended text is dropped.
		const extras = [
			...(pathHint ? [{ type: "text", text: pathHint }] : []),
			...nested.map((block) => ({ type: "text", text: block.text })),
			...(twins ? [{ type: "text", text: twins }] : []),
		];
		const hinted = extras.length ? { content: [...content, ...extras] } : undefined;
		if (!queued) return hinted;
		// Structured browser failures already carry the precise recovery step.
		if (event.isError && ['browser_session', 'render_see'].includes(event.toolName) && typeof event.details?.failure?.nextStep === 'string') return hinted;
		const rule = event.isError ? matchHook(event.toolName, queued.input, true, event) : queued.success;
		if (!rule || shown.has(rule.key)) return hinted;
		shown.add(rule.key);

		const sink = sessionObservability()[HEALTH_SINK];
		if (typeof sink === "function") {
			try { sink("session_hook.decision", {
				hook: rule.key,
				decision: "annotate",
				tool: event.toolName,
				count: 1,
			}); } catch { /* Telemetry must never turn a successful tool into an error. */ }
			// Visible receipt: the user sees which workflow hook fired and where.
			try { sink("hook.fired", { hook: rule.key, tool: event.toolName, decision: event.isError ? "recovery" : "guidance" }); } catch { /* display only */ }
		}
		// The observer sees the same guidance the agent was given.
		try { pi.events?.emit?.("harness-hook-fired", { hook: rule.key, tool: event.toolName, line: rule.line }); } catch { /* optional bridge */ }

		return {
			content: [
				...content,
				...extras,
				{ type: "text", text: `[session-hooks] ${rule.line}` },
			],
		};
	});
}
