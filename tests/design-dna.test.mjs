import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import * as dna from "../agent/skills/ui-design/scripts/design-dna.mjs";

const script = fileURLToPath(new URL("../agent/skills/ui-design/scripts/design-dna.mjs", import.meta.url));
const near = (actual, expected, tolerance, message) => assert.ok(Math.abs(actual - expected) <= tolerance, `${message ?? ""} expected ${expected} +-${tolerance}, got ${actual}`);

test("parseColor reads hex, rgb, rgba, space syntax, hsl, oklch, lab and color()", () => {
  assert.deepEqual(dna.parseColor("#fff"), { r: 255, g: 255, b: 255, a: 1 });
  assert.deepEqual(dna.parseColor("#11223344"), { r: 17, g: 34, b: 51, a: 68 / 255 });
  assert.deepEqual(dna.parseColor("rgb(10, 20, 30)"), { r: 10, g: 20, b: 30, a: 1 });
  assert.deepEqual(dna.parseColor("rgba(10, 20, 30, 0.5)"), { r: 10, g: 20, b: 30, a: 0.5 });
  assert.deepEqual(dna.parseColor("rgb(10 20 30 / 25%)"), { r: 10, g: 20, b: 30, a: 0.25 });
  assert.deepEqual(dna.parseColor("rgba(0, 0, 0, 0)"), { r: 0, g: 0, b: 0, a: 0 });
  assert.equal(dna.parseColor("transparent").a, 0);
  const red = dna.parseColor("hsl(0 100% 50%)");
  near(red.r, 255, 0.5); near(red.g, 0, 0.5);
  const ok = dna.parseColor("oklch(0.628 0.2577 29.23)");
  near(ok.r, 255, 1.5, "oklch red r"); near(ok.g, 0, 2, "oklch red g");
  assert.equal(dna.rgbToHex(dna.parseColor("oklch(1 0 0)")), "#ffffff");
  assert.equal(dna.rgbToHex(dna.parseColor("oklch(0% 0 0)")), "#000000");
  assert.equal(dna.rgbToHex(dna.parseColor("lab(100 0 0)")), "#ffffff");
  assert.equal(dna.rgbToHex(dna.parseColor("color(srgb 1 0.5 0)")), "#ff8000");
  assert.equal(dna.rgbToHex(dna.parseColor("color(display-p3 1 1 1)")), "#ffffff");
  assert.equal(dna.parseColor("var(--x)"), null);
  assert.equal(dna.parseColor("currentcolor"), null);
  assert.equal(dna.parseColor(undefined), null);
});

test("sRGB to OKLab/OKLCH matches known values", () => {
  const white = dna.rgbToOklch({ r: 255, g: 255, b: 255 });
  near(white.L, 1, 1e-4); near(white.C, 0, 1e-4);
  const black = dna.rgbToOklch({ r: 0, g: 0, b: 0 });
  near(black.L, 0, 1e-6); near(black.C, 0, 1e-6);
  const red = dna.rgbToOklch({ r: 255, g: 0, b: 0 }); // oklch(62.8% 0.2577 29.23)
  near(red.L, 0.628, 0.001); near(red.C, 0.2577, 0.001); near(red.H, 29.23, 0.1);
  assert.equal(dna.formatOklch({ l: 0.628, c: 0.258, h: 29 }), "oklch(0.63 0.26 29)");
  assert.equal(dna.formatOklch({ l: 1, c: 0, h: 0 }), "oklch(1 0 0)");
});

test("WCAG contrast: black on white is 21:1, equal colours 1:1, a translucent fg is composited first", () => {
  near(dna.contrastRatio("#000000", "#ffffff"), 21, 1e-9);
  near(dna.contrastRatio("#ffffff", "#000000"), 21, 1e-9);
  near(dna.contrastRatio("#777777", "#777777"), 1, 1e-9);
  near(dna.contrastRatio("#767676", "#ffffff"), 4.54, 0.01); // the AA threshold grey
  const over = dna.compositeOver({ r: 0, g: 0, b: 0, a: 0.5 }, { r: 255, g: 255, b: 255 });
  near(over.r, 127.5, 1e-9);
});

test("clusterColors merges near-identical colours, keeps a real hex and assigns roles", () => {
  const clusters = dna.clusterColors([
    { hex: "#ffffff", weights: { bg: 1000 } },
    { hex: "#fefefe", weights: { bg: 40 } },
    { hex: "#f6f6f4", weights: { bg: 200 } },
    { hex: "#111111", weights: { text: 500 } },
    { hex: "#121212", weights: { text: 30 } },
    { hex: "#8a8a8a", weights: { text: 60 } },
    { hex: "#e8590c", weights: { bg: 8, text: 4 } },
    { hex: "#e0e0e0", weights: { border: 50 } },
  ]);
  const hexes = clusters.map((c) => c.hex);
  assert.ok(!hexes.includes("#fefefe") && !hexes.includes("#121212"), `near duplicates were merged: ${hexes}`);
  assert.equal(clusters.length, 6);
  const role = (hex) => clusters.find((c) => c.hex === hex).role;
  assert.equal(role("#ffffff"), "page background");
  assert.equal(role("#111111"), "text");
  assert.equal(role("#e8590c"), "accent");
  assert.equal(role("#8a8a8a"), "muted text");
  assert.equal(role("#e0e0e0"), "border");
  assert.equal(role("#f6f6f4"), "surface");
  near(clusters.find((c) => c.hex === "#ffffff").shares.bg, 1040 / 1248, 0.001);
  assert.deepEqual(Object.keys(clusters[0].oklch), ["l", "c", "h"]);
});

test("clusterColors keeps a chromatic accent when it would be cut by the cluster limit", () => {
  const grays = Array.from({ length: 12 }, (_, i) => ({ hex: `#${(i * 20 + 10).toString(16).padStart(2, "0").repeat(3)}`, weights: { bg: 100 - i } }));
  const clusters = dna.clusterColors([...grays, { hex: "#2f6bff", weights: { bg: 0.5 } }], { max: 6 });
  assert.equal(clusters.length, 6);
  assert.ok(clusters.some((c) => c.hex === "#2f6bff"));
});

test("detectBaseUnit finds 8 for [8,16,24,32,12], 4 for a 4-grid, 1 for odd values", () => {
  assert.equal(dna.detectBaseUnit([8, 16, 24, 32, 12]), 8);
  assert.equal(dna.detectBaseUnit([4, 8, 12, 20, 28, 36]), 4);
  assert.equal(dna.detectBaseUnit([[8, 10], [16, 10], [5, 1]]), 8);
  assert.equal(dna.detectBaseUnit([3, 7, 11, 13]), 1);
  assert.equal(dna.detectBaseUnit([]), null);
});

test("spacingScale lists the used values ascending and the base", () => {
  const hist = new Map([[16, 50], [8, 30], [24, 15], [32, 4], [13, 0.2]]);
  assert.deepEqual(dna.spacingScale(hist), { base: 8, scale: [8, 16, 24, 32] });
});

test("typeScale: ratio between steps and its classic name", () => {
  const scale = dna.typeScale(new Map([[16, 700], [20, 150], [25, 100], [31.25, 50]]));
  assert.deepEqual(scale.steps.map((s) => s.px), [16, 20, 25, 31.3]);
  assert.equal(scale.ratio, 1.25);
  assert.equal(scale.named, "major third");
  assert.deepEqual(dna.typeScale(new Map()), { steps: [], ratios: [], ratio: null, named: null });
  assert.equal(dna.typeScale(new Map([[16, 100]])).ratio, null);
});

test("firstFamily unquotes the first family of a stack", () => {
  assert.equal(dna.firstFamily('"Söhne", system-ui, sans-serif'), "Söhne");
  assert.equal(dna.firstFamily("'Playfair Display', serif"), "Playfair Display");
  assert.equal(dna.firstFamily("Inter, Arial"), "Inter");
  assert.equal(dna.firstFamily(""), "");
});

test("parseArgs and resolveTarget refuse what the brief refuses", () => {
  assert.deepEqual(dna.parseArgs(["https://example.com"], {}).widths, [390, 1440]);
  assert.deepEqual(dna.parseArgs(["x.html", "--widths", "800,1200", "--json"], {}).widths, [800, 1200]);
  assert.equal(dna.parseArgs(["x.html"], { PI_RENDER_BROWSER_CHANNEL: "chrome" }).channel, "chrome");
  assert.throws(() => dna.parseArgs([], {}), /expected a URL or \.html file; arrived nothing/);
  assert.throws(() => dna.parseArgs(["x.html", "--widths", "10"], {}), /arrived "10"/);
  assert.throws(() => dna.parseArgs(["x.html", "--wat"], {}), /arrived --wat/);
  assert.throws(() => dna.parseArgs(["x.html", "--out"], {}), /expected a value after --out/);
  assert.equal(dna.resolveTarget("https://example.com/a?b=1").label, "example.com");
  assert.throws(() => dna.resolveTarget("file:///etc/passwd"), /arrived the scheme file:/);
  assert.throws(() => dna.resolveTarget("javascript://alert(1)"), /arrived the scheme javascript:/);
  assert.throws(() => dna.resolveTarget("/nonexistent/page.html"), /existing \.html file/);
  assert.throws(() => dna.resolveTarget(script), /existing \.html file/);
});

test("analyzeRaw and formatReport on a small synthetic measurement", () => {
  const nodes = [
    { p: -1, bg: "rgba(0, 0, 0, 0)", bi: 0 }, // 0 html
    { p: 0, bg: "rgb(255, 255, 255)", bi: 0 }, // 1 body
    { p: 1, bg: "rgb(10, 37, 64)", bi: 0 }, // 2 dark band
    { p: 1, bg: "rgba(0, 0, 0, 0)", bi: 0 }, // 3 plain
  ];
  const text = (n, fs, col, extra = {}) => ({ n, x: 0, w: 1000, a: 1000 * fs, ta: 500 * fs, col, bg: nodes[n].bg, ff: '"Inter", sans-serif', fs, fw: 400, lh: `${fs * 1.5}px`, ls: "normal", ...extra });
  const raw = {
    vw: 1440, vh: 900, docH: 2700, sections: 3, totalNodes: 10, canvasPainted: true, nodes,
    samples: [
      { n: 1, x: 0, w: 1440, a: 1440 * 2700, ta: 0, bg: nodes[1].bg, sp: [8, 16, 24] },
      { n: 2, x: 0, w: 1440, a: 1440 * 600, ta: 0, bg: nodes[2].bg, sp: [16, 32], g: 2, r: 8 },
      text(3, 16, "rgb(66, 84, 102)", { sp: [8, 16], x: 120, w: 1200 }),
      text(3, 16, "rgb(66, 84, 102)", { sp: [16] }),
      text(2, 48, "rgb(255, 255, 255)", { ta: 800, fw: 600, lh: "52.8px", ls: "-0.96px", g: 1, sh: "rgba(0, 0, 0, 0.1) 0px 4px 6px" }),
      text(3, 12, "rgb(180, 188, 196)", { bd: [["rgb(229, 229, 229)", 1440, 1]], t: 1 }),
    ],
    tokens: [["--brand", "#e8590c"]], tokenTotal: 1, loadedFonts: ["Inter"], famRendered: [], reducedMotionRules: 1, blockedSheets: 0,
  };
  const analysis = dna.analyzeRaw(raw);
  assert.equal(analysis.palette.find((c) => c.role === "page background").hex, "#ffffff");
  assert.ok(analysis.palette.some((c) => c.hex === "#0a2540"), "dark band colour survives");
  assert.equal(analysis.type.body.px, 16);
  assert.equal(analysis.type.body.lineHeight, 1.5);
  assert.equal(analysis.type.largest.px, 48);
  assert.equal(analysis.type.largest.letterSpacing, -0.02);
  assert.equal(analysis.type.families[0].family, "Inter");
  assert.equal(analysis.spacing.base, 8);
  assert.equal(analysis.layout.contentWidth, 1200);
  assert.equal(analysis.layout.grid, 1);
  assert.equal(analysis.layout.flex, 1);
  assert.equal(analysis.shadows.distinct, 1);
  assert.equal(analysis.motion.reducedMotion, true);
  assert.equal(analysis.contrast.body.fg, "#425466");
  assert.ok(analysis.contrast.body.ratio > 7);
  assert.equal(analysis.contrast.lowest.fg, "#b4bcc4");
  const markdown = dna.formatReport({ label: "fixture", title: "Fixture", widths: [1440], perWidth: { 1440: analysis }, tokens: analysis.tokens, files: { screenshots: { 1440: "/tmp/x/shot-1440.jpg" }, json: "/tmp/x/dna.json" } });
  assert.match(markdown, /## 1440 px: 3 screens tall, content 1200 px centred/);
  assert.match(markdown, /page background/);
  assert.match(markdown, /--brand: #e8590c/);
  assert.ok(Buffer.byteLength(markdown) < 3072, `report is compact: ${Buffer.byteLength(markdown)} bytes`);
});

// End to end: needs a launchable Chromium (bundled or the chrome channel).
let skipReason = false;
try {
  const browser = await dna.launchBrowser(dna.loadPlaywright());
  await browser.close();
} catch (error) {
  skipReason = `no Chromium can launch: ${String(error.message).split("\n")[0]}`;
}

test("end to end: the CLI measures a fixture page", { skip: skipReason }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "design-dna-test-"));
  try {
    const page = path.join(dir, "fixture.html");
    fs.writeFileSync(page, `<!doctype html><html><head><meta charset="utf-8"><title>Fixture</title>
<style>
  :root { --accent: #e8590c; --space: 8px; }
  body { margin: 0; font: 17px/1.6 Georgia, serif; color: #1c1917; background: #fafaf9; }
  main { max-width: 800px; margin: 0 auto; padding: 48px 24px; }
  h1 { font-size: 48px; margin: 0 0 16px; }
  .cta { display: inline-block; padding: 24px 80px; background: var(--accent); color: #fff; border-radius: 12px; font-size: 20px; }
</style></head><body><main>
<h1>Harbour tide tables</h1>
<p>Low water at the breakwater is at six in the morning and again a little after six in the evening, with a spring range of nearly four metres.</p>
<p>Check the table before you leave the mooring; the channel dries at half tide and nothing in it forgives a keel.</p>
<a class="cta">Open the table</a>
</main></body></html>`);
    const result = spawnSync(process.execPath, [script, page, "--json", "--widths", "900", "--out", path.join(dir, "out")], { encoding: "utf8", timeout: 120_000 });
    assert.equal(result.status, 0, result.stderr);
    const json = JSON.parse(result.stdout);
    const analysis = json.perWidth["900"];
    assert.ok(analysis.palette.some((c) => dna.deltaEOk(c.hex, "#e8590c") < 2.5), `accent in palette: ${analysis.palette.map((c) => c.hex)}`);
    assert.equal(analysis.type.body.px, 17);
    assert.equal(analysis.type.largest.px, 48);
    assert.equal(analysis.type.families[0].family, "Georgia");
    assert.ok(json.tokens.items.some(([name, value]) => name === "--accent" && value === "#e8590c"));
    assert.ok(fs.statSync(json.files.screenshots["900"]).size > 1000, "screenshot written");
    assert.ok(fs.existsSync(json.files.json));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
