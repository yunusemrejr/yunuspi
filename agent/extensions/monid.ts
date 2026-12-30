/**
 * Monid AI MCP gateway extension for yunuspi (https://mcp.monid.ai/v1).
 * Reads the Bearer API key from MONID_API_KEY or ~/.config/monid/api_key (mode 0600).
 * Exposes one lean `monid` tool covering discover, inspect, run, get_run, balance, and all Monid MCP tools.
 */
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Type } from "typebox";

const DEFAULT_URL = "https://mcp.monid.ai/v1";
const TIMEOUT_MS = 120_000;
const MAX_RESPONSE_BYTES = 10 * 1024 * 1024;
const ACTIONS = [
	"discover",
	"inspect",
	"run",
	"get_run",
	"list_runs",
	"stop_run",
	"balance",
	"list_resources",
	"get_resource",
	"get_resource_external",
	"list_resource_events",
	"release_resource",
	"promo_codes",
	"redeem_promo_code",
	"topup",
	"list_workspaces",
	"feedback",
	"dispute",
	"call",
] as const;

const keyFile = () => process.env.MONID_API_KEY_FILE || path.join(os.homedir(), ".config", "monid", "api_key");
const mcpUrl = () => process.env.MONID_MCP_URL || DEFAULT_URL;

async function loadApiKey(): Promise<string> {
	const envKey = process.env.MONID_API_KEY?.trim();
	if (envKey) return envKey;
	try {
		const raw = (await readFile(keyFile(), "utf8")).trim();
		if (raw) return raw;
	} catch { /* reported below */ }
	throw new Error(`Monid API key not found (set MONID_API_KEY or create ${keyFile()}).`);
}

function sanitize(text: string, key: string): string {
	return key ? text.replaceAll(key, "[REDACTED]") : text;
}

function parseMcpBody(text: string, contentType: string): any {
	const trimmed = text.trim();
	if (!trimmed) return {};
	if (!contentType.toLowerCase().includes("text/event-stream")) return JSON.parse(trimmed);
	const events: any[] = [];
	let data: string[] = [];
	const flush = () => {
		if (!data.length) return;
		const payload = data.join("\n").trim();
		data = [];
		if (!payload || payload === "[DONE]") return;
		try {
			events.push(JSON.parse(payload));
		} catch {
			// Ignore non-JSON SSE keepalive/status frames.
		}
	};
	for (const line of trimmed.split(/\r?\n/)) {
		if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
		else if (!line.trim()) flush();
	}
	flush();
	return events.at(-1) ?? {};
}

async function readBoundedText(response: Response, limitBytes = MAX_RESPONSE_BYTES): Promise<string> {
	const contentLength = Number(response.headers.get("content-length"));
	if (Number.isFinite(contentLength) && contentLength > limitBytes) {
		throw new Error(`Monid response exceeds ${Math.round(limitBytes / (1024 * 1024))} MiB limit.`);
	}
	if (!response.body) {
		const text = await response.text();
		if (Buffer.byteLength(text, "utf8") > limitBytes) {
			throw new Error(`Monid response exceeds ${Math.round(limitBytes / (1024 * 1024))} MiB limit.`);
		}
		return text;
	}
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value) continue;
			total += value.byteLength;
			if (total > limitBytes) {
				await reader.cancel().catch(() => {});
				throw new Error(`Monid response exceeds ${Math.round(limitBytes / (1024 * 1024))} MiB limit.`);
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}
	return Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength))).toString("utf8");
}

function formatContentBlock(p: any): string | undefined {
	if (!p || typeof p !== "object") return undefined;
	if (p.type === "text" && typeof p.text === "string") return p.text;
	if (p.type === "image") {
		const mime = typeof p.mimeType === "string" ? p.mimeType : "unknown";
		const bytes = typeof p.data === "string" ? Buffer.byteLength(p.data, "base64") : 0;
		return `[image: ${mime}, ${bytes} bytes]`;
	}
	if (p.type === "resource" || p.type === "resource_link") {
		const resObj = p.resource && typeof p.resource === "object" ? p.resource : p;
		const uri = typeof resObj.uri === "string" ? resObj.uri : "unknown";
		const mime = typeof resObj.mimeType === "string" ? ` (${resObj.mimeType})` : "";
		const text = typeof resObj.text === "string" && resObj.text ? `\n${resObj.text}` : "";
		return `[resource: ${uri}${mime}]${text}`;
	}
	try {
		const json = JSON.stringify(p);
		return json.length > 500 ? `${json.slice(0, 500)}…` : json;
	} catch {
		return undefined;
	}
}

function formatResult(res: any): { text: string; isError: boolean } {
	if (res?.error) {
		const msg = typeof res.error?.message === "string" ? res.error.message : JSON.stringify(res.error);
		return { text: `Monid error: ${msg}`, isError: true };
	}
	const result = res?.result;
	const parts = Array.isArray(result?.content)
		? result.content.map(formatContentBlock).filter((s: unknown): s is string => typeof s === "string" && s.length > 0)
		: [];
	const text = parts.join("\n").trim() || JSON.stringify(result ?? res, null, 2);
	return { text, isError: Boolean(result?.isError) };
}

async function callMonidTool(
	toolName: string,
	args: Record<string, unknown>,
	signal?: AbortSignal,
): Promise<{ text: string; isError: boolean }> {
	if (process.env.PI_OFFLINE === "1") {
		return { text: "Monid is unavailable while offline (PI_OFFLINE=1).", isError: true };
	}
	let apiKey: string;
	try {
		apiKey = await loadApiKey();
	} catch (err: any) {
		return { text: err instanceof Error ? err.message : String(err), isError: true };
	}
	const timeout = AbortSignal.timeout(TIMEOUT_MS);
	const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
	try {
		const response = await fetch(mcpUrl(), {
			method: "POST",
			redirect: "error",
			headers: {
				"Content-Type": "application/json",
				Accept: "application/json, text/event-stream",
				Authorization: `Bearer ${apiKey}`,
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: { name: toolName, arguments: args },
			}),
			signal: combined,
		});
		const raw = await readBoundedText(response);
		if (!response.ok) {
			return { text: `Monid HTTP ${response.status}: ${sanitize(raw.slice(0, 500), apiKey)}`, isError: true };
		}
		const parsed = parseMcpBody(raw, response.headers.get("content-type") || "");
		const out = formatResult(parsed);
		return { text: sanitize(out.text, apiKey), isError: out.isError };
	} catch (err: any) {
		if (signal?.aborted) throw err;
		const msg = err instanceof Error ? err.message : String(err);
		return { text: `Monid request failed: ${sanitize(msg, apiKey)}`, isError: true };
	}
}

export default function monid(pi: any) {
	pi.registerTool({
		name: "monid",
		label: "Monid AI",
		description: "Discover and execute external data endpoints via Monid AI (web scraping, enrichment, social media, search, APIs). Workflow: discover(query) -> inspect(provider, endpoint) -> run(provider, endpoint, input) -> get_run(runId). Discovering/inspecting/balance are free; run uses prepaid Monid balance.",
		parameters: Type.Object({
			action: Type.Union(ACTIONS.map(a => Type.Literal(a)), { description: "Monid action (or 'call' with tool name)." }),
			tool: Type.Optional(Type.String({ description: "Explicit Monid MCP tool name when action='call'." })),
			query: Type.Optional(Type.String({ description: "Short search query for action='discover'." })),
			limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
			provider: Type.Optional(Type.String({ description: "Provider slug for inspect/run." })),
			endpoint: Type.Optional(Type.String({ description: "Endpoint path for inspect/run." })),
			input: Type.Optional(Type.Record(Type.String(), Type.Unknown(), { description: "Input object for run." })),
			args: Type.Optional(Type.Record(Type.String(), Type.Unknown(), { description: "Raw MCP tool arguments." })),
			runId: Type.Optional(Type.String({ description: "Run ID for get_run/stop_run." })),
		}, { additionalProperties: true }),
		async execute(_id: string, raw: any, signal?: AbortSignal) {
			const action = String(raw?.action ?? "").trim();
			if (!(ACTIONS as readonly string[]).includes(action)) {
				return {
					content: [{ type: "text", text: `Unknown Monid action "${action}". Use one of: ${ACTIONS.join(", ")}.` }],
					isError: true,
				};
			}
			const toolName = action === "call" ? String(raw?.tool ?? "").trim() : `monid_${action}`;
			if (!toolName || !toolName.startsWith("monid_")) {
				return {
					content: [{ type: "text", text: "When action='call', provide tool='monid_<name>'." }],
					isError: true,
				};
			}
			const pass: Record<string, unknown> = {};
			if (raw?.args && typeof raw.args === "object") Object.assign(pass, raw.args);
			for (const [k, v] of Object.entries(raw ?? {})) {
				if (k === "action" || k === "tool" || k === "args" || v === undefined) continue;
				if (!(k in pass)) pass[k] = v;
			}
			const res = await callMonidTool(toolName, pass, signal);
			return {
				content: [{ type: "text", text: res.text }],
				isError: res.isError,
			};
		},
	});
}
