/**
 * Parity harness: the bundled extension path must register exactly what the jiti path registers.
 *
 * Every run is a fresh Node process that loads the same ordered list of the real extension entries
 * through the loader, so jiti caches and module state cannot leak between them. The bundled side runs
 * cold (builds one bundle per entry into a temp agent dir) and warm; the jiti side runs with
 * PI_EXTENSION_BUNDLES=0. A fallback is reported, not failed: an extension that cannot be bundled
 * (plain .js entry, computed import(), import.meta.resolve) is expected to load through jiti, and only
 * a difference in what it registers is a parity failure.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { discoverExtensionEntries } from "./helpers/extension-registry-dump.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const helper = path.join(repoRoot, "tests/helpers/extension-registry-dump.mjs");
// 56 standalone entries, six forks and two fork resource modules.
const EXPECTED_EXTENSIONS = 64;
const RUN_TIMEOUT_MS = 5 * 60 * 1000;

const directory = fs.mkdtempSync(path.join(os.tmpdir(), "pi-extension-parity-"));
const agentDir = path.join(directory, "agent");
const entriesFile = path.join(directory, "entries.json");
fs.mkdirSync(agentDir, { recursive: true });

test.after(() => {
    fs.rmSync(directory, { recursive: true, force: true });
});

function runDump(label, bundles) {
    const out = path.join(directory, `dump-${label}.json`);
    const env = {
        ...process.env,
        PI_CODING_AGENT_DIR: agentDir,
        PI_EXTENSION_ENTRIES: entriesFile,
        PI_EXTENSION_DUMP_OUT: out,
        PI_OFFLINE: "1",
    };
    delete env.PI_EXTENSION_BUNDLES;
    if (bundles === 0) env.PI_EXTENSION_BUNDLES = "0";
    const started = performance.now();
    const result = spawnSync(process.execPath, [helper], {
        cwd: repoRoot,
        env,
        encoding: "utf8",
        timeout: RUN_TIMEOUT_MS,
        maxBuffer: 32 * 1024 * 1024,
    });
    const wallMs = Math.round(performance.now() - started);
    assert.equal(result.error, undefined, `spawn ${label}: ${result.error?.message}`);
    assert.equal(
        result.status,
        0,
        `${label} run exited ${result.status}${result.signal ? ` (${result.signal})` : ""}:\n${result.stderr}`,
    );
    const dump = JSON.parse(fs.readFileSync(out, "utf8"));
    dump.wallMs = wallMs;
    // The helper writes its own JSON; anything else on stderr is extension noise worth seeing on failure.
    dump.stderr = result.stderr;
    return dump;
}

const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];

function compareEntry(reference, candidate) {
    const differences = [];
    for (const field of ["ok", "error", "tools", "commands", "flags", "shortcuts", "handlers"]) {
        if (JSON.stringify(reference[field]) !== JSON.stringify(candidate[field])) {
            differences.push({
                field,
                expected: reference[field],
                actual: candidate[field],
            });
        }
    }
    return differences;
}

/** Assert every extension registers the same things on both sides; return the list of differences. */
function compareDumps(reference, candidate, label) {
    const byPath = new Map(candidate.entries.map((entry) => [entry.path, entry]));
    const differences = [];
    for (const entry of reference.entries) {
        const other = byPath.get(entry.path);
        if (!other) {
            differences.push({ path: entry.path, field: "presence", expected: "loaded", actual: "missing" });
            continue;
        }
        for (const difference of compareEntry(entry, other)) differences.push({ path: entry.path, ...difference });
    }
    if (differences.length > 0) {
        assert.fail(
            `${label}: ${differences.length} registration difference(s):\n${JSON.stringify(differences, null, 2)}`,
        );
    }
    return differences;
}

test(
    "bundled extensions register exactly what the jiti path registers",
    { timeout: 15 * 60 * 1000 },
    () => {
        const entries = discoverExtensionEntries(path.join(repoRoot, "agent/extensions"));
        fs.writeFileSync(entriesFile, JSON.stringify(entries));
        assert.equal(
            entries.length,
            EXPECTED_EXTENSIONS,
            `discovery found ${entries.length} entries, expected ${EXPECTED_EXTENSIONS}`,
        );
        console.log(`extensions discovered: ${entries.length}`);

        // Cold bundle run: builds one bundle per entry into the temp agent dir.
        const cold = runDump("bundles-cold", undefined);
        assert.equal(cold.bundles, null, "cold run must have PI_EXTENSION_BUNDLES unset");

        // Warm bundle runs reuse the cache; three samples for the median load time.
        const warm = [runDump("bundles-warm-1", undefined), runDump("bundles-warm-2", undefined), runDump("bundles-warm-3", undefined)];

        // jiti side: one prime run for the jiti disk cache, then three samples.
        runDump("jiti-prime", 0);
        const jiti = [runDump("jiti-1", 0), runDump("jiti-2", 0), runDump("jiti-3", 0)];
        assert.equal(jiti[0].bundles, "0");

        // Parity: cold vs warm, cold vs jiti.
        compareDumps(cold, warm[0], "cold vs warm (bundle cache)");
        compareDumps(cold, jiti[0], "bundle vs jiti");

        // Fallbacks: expected for some entries; fail only on a registration difference.
        const fallbacks = cold.fallbacks;
        const fallbackPaths = new Set(fallbacks.map((item) => item.entry));
        const warmFallbacks = warm[0].fallbacks;
        assert.deepEqual(
            warmFallbacks.map((item) => [item.entry, item.reason]),
            fallbacks.map((item) => [item.entry, item.reason]),
            "fallback set must not change between cold and warm runs",
        );
        for (const item of fallbacks) {
            assert.ok(
                entries.includes(item.entry),
                `fallback reported for an entry outside the discovered list: ${item.entry}`,
            );
            console.log(`fallback: ${path.relative(repoRoot, item.entry)} — ${item.reason}`);
        }
        const bundledCount = entries.length - fallbacks.length;
        console.log(`fallbacks: ${fallbacks.length} of ${entries.length} (bundled: ${bundledCount})`);
        assert.equal(typeof fallbacks.length, "number");
        assert.equal(bundledCount + fallbacks.length, entries.length);

        // A bundle-side load error for an entry that did not fall back is a hard failure.
        const bundleErrors = cold.errors.filter((error) => !fallbackPaths.has(error.path));
        assert.deepEqual(bundleErrors, [], `bundle-side load errors that are not fallbacks: ${JSON.stringify(bundleErrors)}`);

        // Cache shape: one sidecar per entry, one .mjs per successfully bundled entry.
        const cacheDir = path.join(agentDir, "cache", "extension-bundles");
        const files = fs.readdirSync(cacheDir);
        const sidecars = files.filter((file) => file.endsWith(".json"));
        const bundles = files.filter((file) => file.endsWith(".mjs"));
        assert.equal(sidecars.length, entries.length, `expected ${entries.length} sidecars in ${cacheDir}`);
        let expectedBundles = 0;
        for (const sidecar of sidecars) {
            const record = JSON.parse(fs.readFileSync(path.join(cacheDir, sidecar), "utf8"));
            if (typeof record.failed === "string") {
                assert.ok(
                    fallbackPaths.has(record.entry),
                    `sidecar ${sidecar} records a failure for an entry that did not fall back: ${record.failed}`,
                );
                continue;
            }
            expectedBundles += 1;
            assert.ok(
                typeof record.file === "string" && record.file.endsWith(".mjs"),
                `sidecar ${sidecar} does not name a bundle: ${record.file}`,
            );
            assert.ok(
                fs.existsSync(path.join(cacheDir, record.file)),
                `sidecar ${sidecar} names a missing bundle ${record.file}`,
            );
        }
        assert.equal(bundles.length, expectedBundles, "one .mjs file per bundled entry");
        const totalBytes = files.reduce((sum, file) => sum + fs.statSync(path.join(cacheDir, file)).size, 0);
        console.log(`cache: ${sidecars.length} sidecars, ${bundles.length} bundles, ${totalBytes} bytes total`);

        const warmLoadMs = median(warm.map((run) => run.loadMs));
        const jitiLoadMs = median(jiti.map((run) => run.loadMs));
        console.log(`cold bundle run: ${cold.loadMs} ms load, ${cold.wallMs} ms process wall clock`);
        console.log(`warm bundle load median: ${warmLoadMs} ms (${warm.map((run) => run.loadMs).join(", ")})`);
        console.log(`jiti load median: ${jitiLoadMs} ms (${jiti.map((run) => run.loadMs).join(", ")})`);
    },
);
