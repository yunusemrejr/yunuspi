#!/usr/bin/env node
/**
 * Offline prompt-cache continuity & effort-switch auditor for saved YunusPi session JSONLs.
 *
 * Separates raw cache hit % from true block-rounded prefix continuity (`realBreaks`),
 * accounting for provider KV cache block alignment (128 tokens typical, 768 on Gemini/Vertex),
 * and tracks uncached input tokens incurred immediately after thinking/effort switches.
 *
 * Usage:
 *   node agent/scripts/cache-audit.mjs [--days 7] [--session <file.jsonl>] [--dir <sessionsDir>] [--json]
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

function defaultSessionsDir() {
	const agentDir = process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
	return path.join(agentDir, "sessions");
}

function blockSizeFor(provider = "", model = "") {
	const key = `${provider}/${model}`.toLowerCase();
	if (key.includes("google") || key.includes("gemini") || key.includes("vertex")) return 768;
	return 128;
}

/**
 * Audit a sequence of parsed session JSONL entries for prompt-cache hit rate,
 * block-rounded prefix continuity, and thinking-level switch cost.
 */
export function auditSessionEntries(entries) {
	let turns = 0;
	let totalInput = 0;
	let totalCacheRead = 0;
	let totalCacheWrite = 0;
	let totalOutput = 0;
	let totalCostUsd = 0;
	let realBreaks = 0;
	let switches = 0;
	let switchUncachedTokens = 0;

	let prevKey = "";
	let prevPromptTokens = 0;
	let prevThinking = "";
	let pendingSwitch = false;
	const byModel = new Map();

	for (const entry of entries) {
		if (!entry || typeof entry !== "object") continue;
		if (entry.type === "thinking_level_change" && typeof entry.thinkingLevel === "string") {
			if (prevThinking && entry.thinkingLevel !== prevThinking) {
				switches++;
				pendingSwitch = true;
			}
			prevThinking = entry.thinkingLevel;
			continue;
		}
		if (entry.type === "compaction") {
			prevPromptTokens = 0;
			continue;
		}
		if (entry.type !== "message" || entry.message?.role !== "assistant") continue;
		const msg = entry.message;
		const usage = msg.usage;
		if (!usage || typeof usage !== "object") continue;
		const input = Number(usage.input) || 0;
		const cacheRead = Number(usage.cacheRead) || 0;
		const cacheWrite = Number(usage.cacheWrite) || 0;
		const output = Number(usage.output) || 0;
		const cost = Number(usage.cost?.total) || 0;
		const promptTokens = input + cacheRead + cacheWrite;
		if (promptTokens <= 0) continue;

		const provider = String(msg.provider || "unknown");
		const model = String(msg.model || "unknown");
		const key = `${provider}/${model}`;
		const blockSize = blockSizeFor(provider, model);

		turns++;
		totalInput += input;
		totalCacheRead += cacheRead;
		totalCacheWrite += cacheWrite;
		totalOutput += output;
		totalCostUsd += cost;

		const bucket = byModel.get(key) ?? { turns: 0, promptTokens: 0, cacheRead: 0, uncached: 0, realBreaks: 0, costUsd: 0 };
		bucket.turns++;
		bucket.promptTokens += promptTokens;
		bucket.cacheRead += cacheRead;
		bucket.uncached += input + cacheWrite;
		bucket.costUsd += cost;

		if (pendingSwitch) {
			switchUncachedTokens += input + cacheWrite;
			pendingSwitch = false;
		}

		// A true prefix break occurs on the same provider/model when we had a substantial
		// prior prompt (>= 2 blocks) and cacheRead falls well below the block-rounded prior prefix.
		if (key === prevKey && prevPromptTokens >= blockSize * 2) {
			const expectedCached = Math.floor(prevPromptTokens / blockSize) * blockSize;
			if (cacheRead + blockSize < expectedCached * 0.85) {
				realBreaks++;
				bucket.realBreaks++;
			}
		}

		byModel.set(key, bucket);
		prevKey = key;
		prevPromptTokens = promptTokens;
	}

	const totalPrompt = totalInput + totalCacheRead + totalCacheWrite;
	const hitRate = totalPrompt > 0 ? totalCacheRead / totalPrompt : 0;
	return {
		turns,
		totalPromptTokens: totalPrompt,
		totalInputTokens: totalInput,
		totalCacheReadTokens: totalCacheRead,
		totalCacheWriteTokens: totalCacheWrite,
		totalOutputTokens: totalOutput,
		totalCostUsd,
		hitRate,
		realBreaks,
		switches,
		switchUncachedTokens,
		models: Object.fromEntries(
			[...byModel.entries()].map(([k, v]) => [k, { ...v, hitRate: v.promptTokens > 0 ? v.cacheRead / v.promptTokens : 0 }]),
		),
	};
}

export function auditSessionFile(filePath) {
	const raw = fs.readFileSync(filePath, "utf8");
	const entries = [];
	for (const line of raw.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		try { entries.push(JSON.parse(trimmed)); } catch { /* skip partial tail line */ }
	}
	return auditSessionEntries(entries);
}

function collectJsonlFiles(dir, sinceMs) {
	const out = [];
	const walk = (current) => {
		let items;
		try { items = fs.readdirSync(current, { withFileTypes: true }); } catch { return; }
		for (const item of items) {
			const full = path.join(current, item.name);
			if (item.isDirectory()) walk(full);
			else if (item.isFile() && item.name.endsWith(".jsonl")) {
				try {
					if (fs.statSync(full).mtimeMs >= sinceMs) out.push(full);
				} catch { /* ignore */ }
			}
		}
	};
	walk(dir);
	return out.sort();
}

function main(args) {
	let days = 7;
	let sessionsDir = defaultSessionsDir();
	let singleSession = null;
	let asJson = false;
	for (let i = 0; i < args.length; i++) {
		const a = args[i];
		if (a === "--json") asJson = true;
		else if (a === "--days" && args[i + 1]) days = Math.max(0, Number(args[++i]) || 7);
		else if (a === "--dir" && args[i + 1]) sessionsDir = path.resolve(args[++i]);
		else if (a === "--session" && args[i + 1]) singleSession = path.resolve(args[++i]);
		else if (a === "--help" || a === "-h") {
			console.log("Usage: node agent/scripts/cache-audit.mjs [--days 7] [--dir <dir>] [--session <file.jsonl>] [--json]");
			return;
		}
	}
	const files = singleSession ? [singleSession] : collectJsonlFiles(sessionsDir, Date.now() - days * 86_400_000);
	let turns = 0, promptTokens = 0, cacheRead = 0, cacheWrite = 0, inputTokens = 0, realBreaks = 0, switches = 0, switchUncachedTokens = 0, costUsd = 0;
	const perModel = new Map();

	for (const file of files) {
		let r;
		try { r = auditSessionFile(file); } catch { continue; }
		turns += r.turns;
		promptTokens += r.totalPromptTokens;
		cacheRead += r.totalCacheReadTokens;
		cacheWrite += r.totalCacheWriteTokens;
		inputTokens += r.totalInputTokens;
		realBreaks += r.realBreaks;
		switches += r.switches;
		switchUncachedTokens += r.switchUncachedTokens;
		costUsd += r.totalCostUsd;
		for (const [model, stat] of Object.entries(r.models)) {
			const acc = perModel.get(model) ?? { turns: 0, promptTokens: 0, cacheRead: 0, uncached: 0, realBreaks: 0, costUsd: 0 };
			acc.turns += stat.turns;
			acc.promptTokens += stat.promptTokens;
			acc.cacheRead += stat.cacheRead;
			acc.uncached += stat.uncached;
			acc.realBreaks += stat.realBreaks;
			acc.costUsd += stat.costUsd;
			perModel.set(model, acc);
		}
	}

	const summary = {
		files: files.length,
		days: singleSession ? null : days,
		turns,
		hitRate: promptTokens > 0 ? cacheRead / promptTokens : 0,
		promptTokens,
		cacheReadTokens: cacheRead,
		uncachedTokens: inputTokens + cacheWrite,
		realBreaks,
		switches,
		switchUncachedTokens,
		costUsd,
		models: Object.fromEntries(
			[...perModel.entries()].sort((a, b) => b[1].promptTokens - a[1].promptTokens).map(([k, v]) => [k, {
				...v,
				hitRate: v.promptTokens > 0 ? v.cacheRead / v.promptTokens : 0,
			}]),
		),
	};

	if (asJson) {
		console.log(JSON.stringify(summary, null, 2));
		return;
	}
	console.log(`YunusPi Cache Audit (${summary.files} session${summary.files === 1 ? "" : "s"}, ${summary.turns} turns)`);
	console.log(`  Raw cache hit rate:    ${(summary.hitRate * 100).toFixed(1)}% (${cacheRead.toLocaleString()} / ${promptTokens.toLocaleString()} prompt tokens)`);
	console.log(`  Prefix breaks:         ${realBreaks} (block-rounded continuity drops)`);
	console.log(`  Effort switches:       ${switches} (${switchUncachedTokens.toLocaleString()} uncached tokens on switch turns)`);
	console.log(`  Recorded spend:        $${costUsd.toFixed(4)}`);
	const modelEntries = Object.entries(summary.models);
	if (modelEntries.length > 0) {
		console.log("\nBy model:");
		for (const [model, s] of modelEntries.slice(0, 15)) {
			console.log(`  ${model.padEnd(42)} ${(s.hitRate * 100).toFixed(1).padStart(5)}% hit | ${String(s.turns).padStart(4)} turns | ${String(s.realBreaks).padStart(3)} breaks | $${s.costUsd.toFixed(4)}`);
		}
	}
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
	main(process.argv.slice(2));
}
