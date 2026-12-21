/**
 * Unified secret-free harness configuration (`harness.toml`) with source provenance.
 *
 * Precedence: environment variable (`PI_*` / `YUNUSPI_*`) > `harness.toml` > built-in default.
 * Zero external dependencies: flat TOML parser supporting sections, comments,
 * booleans, numbers, quoted strings, and single/multi-line string arrays.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { agentDir } from "./basics.ts";
import { writeFileAtomicDurable } from "./durable-fs.ts";

export type ConfigValueType = "boolean" | "integer" | "number" | "string" | "string[]";
export type ConfigSource = "env" | "file" | "default";

export interface HarnessConfigSpec<T = unknown> {
	key: string;
	env: string;
	type: ConfigValueType;
	defaultValue: T;
	description: string;
	min?: number;
	max?: number;
	enumValues?: readonly string[];
}

export const HARNESS_CONFIG_SPECS: readonly HarnessConfigSpec[] = [
	{ key: "context.budget_tokens", env: "PI_CONTEXT_BUDGET", type: "integer", defaultValue: 100_000, min: 4_000, max: 2_000_000, description: "Context fold threshold in tokens (when unset, DeepSeek uses 80% of window)." },
	{ key: "context.keep_recent_tokens", env: "PI_CONTEXT_KEEP", type: "integer", defaultValue: 20_000, min: 1_000, max: 500_000, description: "Recent context tail retained after folding/compaction." },
	{ key: "context.tool_result_max_chars", env: "PI_TOOL_RESULT_MAX", type: "integer", defaultValue: 24_000, min: 1_000, max: 250_000, description: "Default character cap for bash/search tool results." },
	{ key: "context.cached_compaction", env: "PI_CACHED_COMPACTION", type: "boolean", defaultValue: true, description: "Replay cached provider prefix during compaction for ~99% cache hit when eligible." },
	{ key: "cost.soft_budget_usd", env: "PI_COST_BUDGET_USD", type: "number", defaultValue: 0, min: 0, max: 10_000, description: "Soft session USD budget that enables economy mode (0 = disabled)." },
	{ key: "cost.adaptive_effort", env: "PI_ADAPTIVE_EFFORT", type: "boolean", defaultValue: true, description: "Lower routine thinking effort when economy mode is active." },
	{ key: "machine.heavy_limit", env: "PI_HEAVY_MACHINE", type: "integer", defaultValue: 0, min: 0, max: 64, description: "Max concurrent heavy jobs across harnesses on this machine (0 = auto by CPU count)." },
	{ key: "machine.worker_limit", env: "PI_WORKERS_MACHINE", type: "integer", defaultValue: 0, min: 0, max: 64, description: "Max concurrent subagent workers across harnesses (0 = auto by CPU count)." },
	{ key: "machine.heavy_wait_seconds", env: "PI_HEAVY_WAIT_S", type: "integer", defaultValue: 20, min: 0, max: 300, description: "Max seconds a heavy command waits for a machine slot before proceeding." },
	{ key: "machine.load_per_core", env: "PI_LOAD_PER_CORE", type: "number", defaultValue: 1.25, min: 0.25, max: 16, description: "Normalized 1-minute CPU load threshold before queuing heavy commands." },
	{ key: "guards.semantic_loop", env: "PI_SEMANTIC_LOOP_GUARD", type: "boolean", defaultValue: true, description: "Detect repeated observation cycles, edit-rollback churn, and edit-mismatch loops." },
	{ key: "guards.edit_twins", env: "PI_EDIT_TWINS", type: "boolean", defaultValue: true, description: "Zero-LLM sibling-bug twin finder after small 1-3 line code edits." },
	{ key: "guards.git_traffic", env: "PI_GIT_TRAFFIC_GUARD", type: "boolean", defaultValue: true, description: "Serialize cross-session git mutations and guard sibling uncommitted work." },
];

const SPEC_BY_KEY = new Map(HARNESS_CONFIG_SPECS.map((s) => [s.key, s]));

export function harnessConfigPath(dir = agentDir()): string {
	return path.join(dir, "harness.toml");
}

function stripTomlComment(line: string): string {
	let quote = "";
	for (let i = 0; i < line.length; i++) {
		const c = line[i];
		if (quote === '"') {
			if (c === "\\") { i++; continue; }
			if (c === '"') quote = "";
		} else if (quote === "'") {
			if (c === "'") quote = "";
		} else {
			if (c === '"' || c === "'") quote = c;
			else if (c === "#") return line.slice(0, i);
		}
	}
	return line;
}

function unquoteString(raw: string): string | undefined {
	const s = raw.trim();
	if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
		try { return JSON.parse(s); } catch { return undefined; }
	}
	if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) {
		return s.slice(1, -1);
	}
	return undefined;
}

function parseTomlValue(raw: string): { ok: true; value: unknown } | { ok: false } {
	const s = raw.trim();
	if (!s) return { ok: false };
	if (s === "true") return { ok: true, value: true };
	if (s === "false") return { ok: true, value: false };
	if (/^[+-]?\d[\d_]*$/.test(s)) {
		const n = Number(s.replaceAll("_", ""));
		return Number.isSafeInteger(n) ? { ok: true, value: n } : { ok: false };
	}
	if (/^[+-]?\d[\d_]*\.\d[\d_]*$/.test(s)) {
		const n = Number(s.replaceAll("_", ""));
		return Number.isFinite(n) ? { ok: true, value: n } : { ok: false };
	}
	const str = unquoteString(s);
	if (str !== undefined) return { ok: true, value: str };
	if (s.startsWith("[") && s.endsWith("]")) {
		const inner = s.slice(1, -1).trim();
		if (!inner) return { ok: true, value: [] };
		const items: string[] = [];
		let cur = "";
		let quote = "";
		for (let i = 0; i < inner.length; i++) {
			const c = inner[i];
			if (quote === '"') {
				cur += c;
				if (c === "\\" && i + 1 < inner.length) { cur += inner[++i]; continue; }
				if (c === '"') quote = "";
			} else if (quote === "'") {
				cur += c;
				if (c === "'") quote = "";
			} else if (c === '"' || c === "'") {
				quote = c;
				cur += c;
			} else if (c === ",") {
				const token = cur.trim();
				if (token) {
					const parsed = unquoteString(token);
					if (parsed === undefined) return { ok: false };
					items.push(parsed);
				}
				cur = "";
			} else {
				cur += c;
			}
		}
		const tail = cur.trim();
		if (tail) {
			const parsed = unquoteString(tail);
			if (parsed === undefined) return { ok: false };
			items.push(parsed);
		}
		return { ok: true, value: items };
	}
	return { ok: false };
}

/** Parse a flat section-based TOML document into dotted `section.key -> value` pairs. */
export function parseFlatToml(source: string): { values: Record<string, unknown>; warnings: string[] } {
	const values: Record<string, unknown> = {};
	const warnings: string[] = [];
	const lines = source.split(/\r?\n/);
	let section = "";
	for (let i = 0; i < lines.length; i++) {
		const cleaned = stripTomlComment(lines[i]).trim();
		if (!cleaned) continue;
		const secMatch = /^\[([A-Za-z0-9_.-]+)\]$/.exec(cleaned);
		if (secMatch) {
			section = secMatch[1];
			continue;
		}
		const eq = cleaned.indexOf("=");
		if (eq <= 0) {
			warnings.push(`line ${i + 1}: ignored malformed entry`);
			continue;
		}
		const rawKey = cleaned.slice(0, eq).trim();
		if (!/^[A-Za-z0-9_-]+$/.test(rawKey)) {
			warnings.push(`line ${i + 1}: invalid key "${rawKey}"`);
			continue;
		}
		let rawVal = cleaned.slice(eq + 1).trim();
		// Support multi-line arrays `[ ... \n ... ]`
		if (rawVal.startsWith("[") && !rawVal.endsWith("]")) {
			const acc = [rawVal];
			while (i + 1 < lines.length) {
				i++;
				const next = stripTomlComment(lines[i]).trim();
				if (!next) continue;
				acc.push(next);
				if (next.endsWith("]")) break;
			}
			rawVal = acc.join(" ");
		}
		const fullKey = section ? `${section}.${rawKey}` : rawKey;
		const parsed = parseTomlValue(rawVal);
		if (!parsed.ok) {
			warnings.push(`line ${i + 1}: invalid value for "${fullKey}"`);
			continue;
		}
		values[fullKey] = parsed.value;
	}
	return { values, warnings };
}

function coerceValue(spec: HarnessConfigSpec, raw: unknown, fromEnv: boolean): { ok: true; value: unknown } | { ok: false; reason: string } {
	if (spec.type === "boolean") {
		if (typeof raw === "boolean") return { ok: true, value: raw };
		if (fromEnv && typeof raw === "string") {
			const s = raw.trim().toLowerCase();
			if (["1", "true", "yes", "on"].includes(s)) return { ok: true, value: true };
			if (["0", "false", "no", "off"].includes(s)) return { ok: true, value: false };
		}
		return { ok: false, reason: "expected boolean (true/false/on/off)" };
	}
	if (spec.type === "integer" || spec.type === "number") {
		const n = typeof raw === "number" ? raw : (fromEnv && typeof raw === "string" && raw.trim() !== "" ? Number(raw.trim()) : NaN);
		if (!Number.isFinite(n)) return { ok: false, reason: `expected ${spec.type}` };
		if (spec.type === "integer" && !Number.isInteger(n)) return { ok: false, reason: "expected integer" };
		if (spec.min !== undefined && n < spec.min) return { ok: false, reason: `must be >= ${spec.min}` };
		if (spec.max !== undefined && n > spec.max) return { ok: false, reason: `must be <= ${spec.max}` };
		return { ok: true, value: n };
	}
	if (spec.type === "string") {
		if (typeof raw !== "string") return { ok: false, reason: "expected string" };
		if (spec.enumValues && !spec.enumValues.includes(raw)) return { ok: false, reason: `must be one of: ${spec.enumValues.join(", ")}` };
		return { ok: true, value: raw };
	}
	if (spec.type === "string[]") {
		if (Array.isArray(raw) && raw.every((x) => typeof x === "string")) return { ok: true, value: raw };
		if (fromEnv && typeof raw === "string") return { ok: true, value: raw.split(",").map((x) => x.trim()).filter(Boolean) };
		return { ok: false, reason: "expected string array" };
	}
	return { ok: false, reason: "unsupported type" };
}

export interface ResolvedConfigEntry {
	key: string;
	env: string;
	value: unknown;
	source: ConfigSource;
	description: string;
}

export interface LoadedHarnessConfig {
	path: string;
	exists: boolean;
	entries: Record<string, ResolvedConfigEntry>;
	warnings: string[];
}

let parsedFileCache: { file: string; mtimeMs: number; size: number; exists: boolean; values: Record<string, unknown>; warnings: string[] } | undefined;

function readCachedToml(file: string): { exists: boolean; values: Record<string, unknown>; warnings: string[] } {
	try {
		const stat = fs.statSync(file);
		if (parsedFileCache && parsedFileCache.file === file && parsedFileCache.exists && parsedFileCache.mtimeMs === stat.mtimeMs && parsedFileCache.size === stat.size) {
			return parsedFileCache;
		}
		const text = fs.readFileSync(file, "utf8");
		const parsed = parseFlatToml(text);
		parsedFileCache = { file, mtimeMs: stat.mtimeMs, size: stat.size, exists: true, values: parsed.values, warnings: parsed.warnings };
		return parsedFileCache;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			parsedFileCache = { file, mtimeMs: 0, size: 0, exists: false, values: {}, warnings: [] };
			return parsedFileCache;
		}
		return { exists: false, values: {}, warnings: [`cannot read ${file}: ${error instanceof Error ? error.message : String(error)}`] };
	}
}

export function loadHarnessConfig(options: { file?: string; env?: NodeJS.ProcessEnv } = {}): LoadedHarnessConfig {
	const file = options.file ?? harnessConfigPath();
	const env = options.env ?? process.env;
	const cached = readCachedToml(file);
	const exists = cached.exists;
	const fileValues = cached.values;
	const warnings = [...cached.warnings];

	for (const key of Object.keys(fileValues)) {
		if (!SPEC_BY_KEY.has(key)) {
			warnings.push(`unknown config key "${key}" in ${path.basename(file)} (ignored)`);
		}
	}

	const entries: Record<string, ResolvedConfigEntry> = {};
	for (const spec of HARNESS_CONFIG_SPECS) {
		const envRaw = env[spec.env];
		if (envRaw !== undefined && envRaw.trim() !== "") {
			const coerced = coerceValue(spec, envRaw, true);
			if (coerced.ok) {
				entries[spec.key] = { key: spec.key, env: spec.env, value: coerced.value, source: "env", description: spec.description };
				continue;
			}
			warnings.push(`invalid env ${spec.env}="${envRaw}" (${coerced.reason}); falling back`);
		}
		if (Object.hasOwn(fileValues, spec.key)) {
			const coerced = coerceValue(spec, fileValues[spec.key], false);
			if (coerced.ok) {
				entries[spec.key] = { key: spec.key, env: spec.env, value: coerced.value, source: "file", description: spec.description };
				continue;
			}
			warnings.push(`invalid ${spec.key} in ${path.basename(file)} (${coerced.reason}); using default`);
		}
		entries[spec.key] = { key: spec.key, env: spec.env, value: spec.defaultValue, source: "default", description: spec.description };
	}

	return { path: file, exists, entries, warnings };
}

export function getHarnessConfigValue<T>(key: string, options?: { file?: string; env?: NodeJS.ProcessEnv }): T {
	const loaded = loadHarnessConfig(options);
	const entry = loaded.entries[key];
	if (!entry) throw new Error(`Unknown harness config key: ${key}`);
	return entry.value as T;
}

/** Generate a fully commented starter `harness.toml` without secrets. */
export function renderStarterHarnessToml(): string {
	const groups = new Map<string, HarnessConfigSpec[]>();
	for (const spec of HARNESS_CONFIG_SPECS) {
		const [section] = spec.key.split(".");
		const list = groups.get(section) ?? [];
		list.push(spec);
		groups.set(section, list);
	}
	const lines: string[] = [
		"# YunusPi harness configuration (secret-free; never put API keys here).",
		"# Precedence: environment variable > this file > built-in default.",
		"# Run `yunuspi config` to inspect effective values and their sources.",
		"",
	];
	for (const [section, specs] of groups) {
		lines.push(`[${section}]`);
		for (const spec of specs) {
			const field = spec.key.slice(section.length + 1);
			const formatted = typeof spec.defaultValue === "string"
				? JSON.stringify(spec.defaultValue)
				: JSON.stringify(spec.defaultValue);
			lines.push(`# ${spec.description} (env: ${spec.env})`);
			lines.push(`# ${field} = ${formatted}`);
		}
		lines.push("");
	}
	return lines.join("\n");
}

/** Write starter `harness.toml` only when absent (never overwrites existing config). */
export function initHarnessConfig(file = harnessConfigPath()): { created: boolean; path: string } {
	if (fs.existsSync(file)) return { created: false, path: file };
	writeFileAtomicDurable(file, renderStarterHarnessToml(), { mode: 0o600, dirMode: 0o700 });
	return { created: true, path: file };
}
