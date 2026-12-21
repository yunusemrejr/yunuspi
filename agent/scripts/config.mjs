#!/usr/bin/env node
/**
 * `yunuspi config [--init] [--json]`
 * Prints effective YunusPi harness settings, their source provenance (env / file / default),
 * and any unknown or invalid key warnings in `harness.toml`.
 * With `--init`, writes a commented starter `harness.toml` only when absent.
 */
import path from "node:path";
import { pathToFileURL } from "node:url";

const libUrl = pathToFileURL(path.resolve(import.meta.dirname, "../extensions/lib/harness-config.ts")).href;
const { initHarnessConfig, loadHarnessConfig } = await import(libUrl);

const args = process.argv.slice(2);
const wantInit = args.includes("--init");
const wantJson = args.includes("--json");
const wantHelp = args.includes("--help") || args.includes("-h");

if (wantHelp) {
	console.log("Usage: yunuspi config [--init] [--json]\n");
	console.log("  --init   Create a commented starter harness.toml if it does not exist.");
	console.log("  --json   Output effective settings and provenance as JSON.");
	process.exit(0);
}

if (wantInit) {
	const result = initHarnessConfig();
	if (wantJson) {
		console.log(JSON.stringify(result, null, 2));
	} else {
		console.log(result.created ? `Created ${result.path}` : `Already exists (untouched): ${result.path}`);
	}
	process.exit(0);
}

const loaded = loadHarnessConfig();
if (wantJson) {
	console.log(JSON.stringify(loaded, null, 2));
	process.exit(0);
}

console.log(`Config file: ${loaded.path} (${loaded.exists ? "loaded" : "not created; run --init to create"})\n`);
const rows = Object.values(loaded.entries);
const keyWidth = Math.max(...rows.map((r) => r.key.length), 10);
const srcWidth = 8;
for (const row of rows) {
	const val = JSON.stringify(row.value);
	const tag = row.source === "env" ? `env:${row.env}` : row.source;
	console.log(`${row.key.padEnd(keyWidth)}  ${tag.padEnd(srcWidth + 16)}  ${val}`);
}
if (loaded.warnings.length > 0) {
	console.log("\nWarnings:");
	for (const warning of loaded.warnings) console.log(`  - ${warning}`);
}
