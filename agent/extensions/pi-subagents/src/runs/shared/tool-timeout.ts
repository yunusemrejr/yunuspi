export const TOOL_TIMEOUT_ENV = "PI_SUBAGENT_TOOL_TIMEOUT_MS";

/** Maximum delay a Node.js timer accepts without overflow. */
const MAX_TIMER_DELAY_MS = 2_147_483_647;

export const DEFAULT_FAST_TOOL_TIMEOUT_MS = 300_000;

export const DEFAULT_FAST_TOOL_TIMEOUT_TOOLS = new Set([
	"read",
	"grep",
	"find",
	"ls",
	"edit",
	"write",
	"structured_output",
]);

/** Tools whose normal job can be to wait for a person or another run. */
export const TOOL_TIMEOUT_EXEMPT_TOOLS = new Set(["contact_supervisor", "intercom", "bg_wait"]);

// Backward-compatible export name for existing callers/tests.
export const TOOL_TIMEOUT_ALLOWLIST = TOOL_TIMEOUT_EXEMPT_TOOLS;

export function isToolTimeoutExempt(toolName: string | undefined): boolean {
	return toolName !== undefined && TOOL_TIMEOUT_EXEMPT_TOOLS.has(toolName);
}

export function defaultToolTimeoutMs(toolName: string | undefined): number | undefined {
	return toolName !== undefined && DEFAULT_FAST_TOOL_TIMEOUT_TOOLS.has(toolName)
		? DEFAULT_FAST_TOOL_TIMEOUT_MS
		: undefined;
}

export function effectiveToolTimeoutMs(toolName: string | undefined, configuredToolTimeoutMs: number | undefined): number | undefined {
	if (isToolTimeoutExempt(toolName)) return undefined;
	return configuredToolTimeoutMs ?? defaultToolTimeoutMs(toolName);
}

export function formatToolTimeoutMessage(toolName: string, timeoutMs: number): string {
	return `Tool '${toolName}' exceeded its timeout of ${timeoutMs}ms.`;
}

export function toolTimeoutCallKey(event: { toolCallId?: unknown; toolName?: unknown }, fallbackId: number): string {
	return typeof event.toolCallId === "string" && event.toolCallId.length > 0
		? `id:${event.toolCallId}`
		: `anon:${String(event.toolName ?? "tool")}:${fallbackId}`;
}

/** Open tool calls, matched by call id, or by tool name in start order when an event carries no id. */
export function createOpenToolCalls<T>() {
	let sequence = 0;
	const calls = new Map<string, { toolName: string; value: T }>();
	const keysByName = new Map<string, string[]>();
	const take = (key: string): T | undefined => {
		const call = calls.get(key);
		if (!call) return undefined;
		calls.delete(key);
		const keys = keysByName.get(call.toolName)?.filter((candidate) => candidate !== key) ?? [];
		if (keys.length > 0) keysByName.set(call.toolName, keys);
		else keysByName.delete(call.toolName);
		return call.value;
	};
	return {
		take,
		add(event: { toolCallId?: unknown; toolName: string }, value: T): string {
			const key = toolTimeoutCallKey(event, ++sequence);
			calls.set(key, { toolName: event.toolName, value });
			keysByName.set(event.toolName, [...(keysByName.get(event.toolName) ?? []), key]);
			return key;
		},
		takeFor(event: { toolCallId?: unknown; toolName?: unknown }): T | undefined {
			const key = typeof event.toolCallId === "string" && event.toolCallId.length > 0
				? `id:${event.toolCallId}`
				: typeof event.toolName === "string"
					? keysByName.get(event.toolName)?.[0]
					: calls.size === 1 ? [...calls.keys()][0] : undefined;
			return key ? take(key) : undefined;
		},
		values: (): T[] => [...calls.values()].map((call) => call.value),
		clear: (): void => {
			calls.clear();
			keysByName.clear();
		},
	};
}

export interface ToolTimeoutResolutionInput {
	/** Per-call value from the subagent tool params (highest precedence). */
	callValue?: unknown;
	/** Agent frontmatter default (second precedence). */
	agentValue?: number;
	/** Global extension config.toolTimeoutMs (third precedence). */
	configValue?: unknown;
	/** PI_SUBAGENT_TOOL_TIMEOUT_MS environment override (lowest precedence). */
	envValue?: string | undefined;
}

/** Resolve the configured hard timeout. Default fast-tool timeouts apply later per tool name. */
export function resolveToolTimeoutMs(input: ToolTimeoutResolutionInput): { toolTimeoutMs?: number; error?: string } {
	const candidates: Array<{ label: string; value: unknown }> = [
		{ label: "toolTimeoutMs", value: input.callValue },
		{ label: "agent.toolTimeoutMs", value: input.agentValue },
		{ label: "config.toolTimeoutMs", value: input.configValue },
	];
	let winner: { label: string; value: unknown } | undefined;
	for (const candidate of candidates) {
		if (candidate.value === undefined) continue;
		winner = candidate;
		break;
	}
	if (winner === undefined && input.envValue !== undefined && input.envValue.trim() !== "") {
		winner = { label: TOOL_TIMEOUT_ENV, value: input.envValue };
	}
	if (winner === undefined) return {};

	let raw: unknown = winner.value;
	let parsed: number;
	if (winner.label === TOOL_TIMEOUT_ENV && typeof raw === "string") {
		parsed = Number(raw);
		if (raw.trim() !== "" && !Number.isNaN(parsed)) raw = parsed;
	}
	if (typeof raw !== "number" || !Number.isInteger(raw) || raw <= 0 || raw > MAX_TIMER_DELAY_MS) {
		return { error: `${winner.label} must be a positive integer no larger than ${MAX_TIMER_DELAY_MS}.` };
	}
	return { toolTimeoutMs: raw };
}

/** Read the environment override without requiring callers to know the name. */
export function toolTimeoutFromEnv(env: NodeJS.ProcessEnv = process.env): string | undefined {
	return env[TOOL_TIMEOUT_ENV];
}
