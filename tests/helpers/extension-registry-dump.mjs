#!/usr/bin/env node
/**
 * Load the real extension inventory through the loader and print what every extension registered,
 * so a parent process can compare the bundled path against the jiti path.
 *
 * Run as a fresh process (the parity test spawns it). Environment:
 *   PI_CODING_AGENT_DIR   agent dir to use (the caller passes a temp dir)
 *   PI_EXTENSION_ENTRIES  path to a JSON array of absolute extension entry paths, in load order
 *   PI_EXTENSION_DUMP_OUT file to write the JSON dump to
 *   PI_EXTENSION_BUNDLES  "0" for the jiti path; unset for the bundled path
 *
 * This file is also importable: discoverExtensionEntries(root) mirrors the loader's own discovery
 * (top-level *.ts/*.js files, then each subdirectory's package.json pi.extensions, index.ts, index.js).
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function readJson(file) {
    try {
        return JSON.parse(fs.readFileSync(file, "utf8"));
    }
    catch {
        return undefined;
    }
}

/** Check discovery independently of the loader and the forks' package.json declarations. */
export function declaredExtensionEntries() {
    const root = path.join(repoRoot, "agent/extensions");
    const manifest = readJson(path.join(root, "manifest.json"));
    return [
        ...manifest.extensions,
        "pi-background-tasks/extensions/background-tasks.ts",
        "pi-lens/dist/index.js",
        "pi-lens/fork-resources.ts",
        "pi-memory/index.ts",
        "pi-subagents/index.ts",
        "pi-subagents/fork-resources.ts",
        "pi-web-access/index.ts",
        "rpiv-todo/index.ts",
    ].map(file => path.join(root, file)).sort();
}

function isExtensionFile(name) {
    return name.endsWith(".ts") || name.endsWith(".js");
}

function resolveExtensionEntries(dir) {
    const manifest = readJson(path.join(dir, "package.json"))?.pi?.extensions;
    if (Array.isArray(manifest) && manifest.length > 0 && manifest.every((p) => typeof p === "string")) {
        const entries = [];
        for (const extPath of manifest) {
            const resolved = path.resolve(dir, extPath);
            if (fs.existsSync(resolved)) entries.push(resolved);
        }
        if (entries.length > 0) return entries;
    }
    for (const index of ["index.ts", "index.js"]) {
        const candidate = path.join(dir, index);
        if (fs.existsSync(candidate)) return [candidate];
    }
    return null;
}

/** The ordered entry list the harness's own discoverExtensionsInDir would produce for `extensionsDir`. */
export function discoverExtensionEntries(extensionsDir) {
    const discovered = [];
    for (const entry of fs.readdirSync(extensionsDir, { withFileTypes: true })) {
        const entryPath = path.join(extensionsDir, entry.name);
        if ((entry.isFile() || entry.isSymbolicLink()) && isExtensionFile(entry.name)) {
            discovered.push(entryPath);
            continue;
        }
        if (entry.isDirectory() || entry.isSymbolicLink()) {
            const entries = resolveExtensionEntries(entryPath);
            if (entries) discovered.push(...entries);
        }
    }
    return discovered;
}

function handlersOf(extension) {
    const handlers = [];
    for (const [event, list] of extension.handlers) handlers.push([event, list.length]);
    return handlers;
}

async function main() {
    const entriesFile = process.env.PI_EXTENSION_ENTRIES;
    const outFile = process.env.PI_EXTENSION_DUMP_OUT;
    if (!entriesFile || !outFile) throw new Error("PI_EXTENSION_ENTRIES and PI_EXTENSION_DUMP_OUT are required");
    const paths = JSON.parse(fs.readFileSync(entriesFile, "utf8"));
    const loaderUrl = pathToFileURL(path.join(repoRoot, "core/coding-agent/src/core/extensions/loader.js")).href;
    const bundlesUrl = pathToFileURL(path.join(repoRoot, "core/coding-agent/src/core/extensions/extension-bundles.js")).href;
    const { loadExtensions } = await import(loaderUrl);
    const { getExtensionBundleFallbacks } = await import(bundlesUrl);

    const started = performance.now();
    const result = await loadExtensions(paths, repoRoot);
    const loadMs = Math.round(performance.now() - started);

    const byPath = new Map();
    for (const extension of result.extensions) {
        byPath.set(extension.path, {
            path: extension.path,
            ok: true,
            tools: [...extension.tools.keys()],
            commands: [...extension.commands.keys()],
            flags: [...extension.flags.keys()],
            shortcuts: [...extension.shortcuts.keys()],
            handlers: handlersOf(extension),
        });
    }
    for (const { path: failedPath, error } of result.errors) {
        byPath.set(failedPath, { path: failedPath, ok: false, error });
    }
    const dump = {
        schema: 1,
        bundles: process.env.PI_EXTENSION_BUNDLES ?? null,
        loadMs,
        entries: paths.map((p) => byPath.get(p) ?? { path: p, ok: false, error: "extension missing from load result" }),
        fallbacks: getExtensionBundleFallbacks(),
        errors: result.errors,
    };
    fs.writeFileSync(outFile, JSON.stringify(dump));
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
    main().catch((error) => {
        process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
        process.exit(1);
    });
}
