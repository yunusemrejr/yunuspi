// The desktop keeps working while hidden or after the machine slept: no throttled timers,
// no pile of queued frames, and the renderer is told when the machine wakes.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const read = (file) => fs.readFileSync(path.resolve(import.meta.dirname, "../desktop", file), "utf8");
const main = read("main.mjs");
const app = read("renderer/app.js");

test("a hidden window keeps its timers and frames", () => {
	const options = main.match(/webPreferences: \{[^}]*\}/)?.[0] ?? "";
	assert.match(options, /backgroundThrottling: false/);
	assert.match(options, /sandbox: true/);
	assert.match(options, /contextIsolation: true/);
});

test("sleep and wake are logged and the renderer is told about the wake", () => {
	assert.match(main, /powerMonitor\.on\('suspend', \(\) => diagnostics\.write\('power-suspend'/);
	assert.match(main, /powerMonitor\.on\('resume', \(\) => \{ diagnostics\.write\('power-resume'[^}]*send\(\{ type: 'power_resume' \}\)/);
	assert.match(app, /case 'power_resume': refreshMeta\(\); scheduleMeta\(\); scheduleRender\(\); break;/);
});

test("scheduleRender queues one frame at a time", () => {
	const body = app.match(/function scheduleRender\(\) \{[\s\S]*?\n\}/)?.[0] ?? "";
	assert.match(body, /if \(renderTimer \|\| framePending\) return;/);
	assert.match(body, /framePending = true; requestAnimationFrame\(\(\) => \{ framePending = false; renderMessages\(\)/);
});
