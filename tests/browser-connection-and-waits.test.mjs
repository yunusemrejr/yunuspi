// Signed-in browser sessions, batch failure outcomes and waits on several matches.
// Every browser profile here is a fake one under a temporary HOME.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { browserFailure } from "../agent/scripts/browser-diagnostics.mjs";
import { probePrograms } from "../agent/scripts/doctor.mjs";
import { registerBrowserSession } from "../agent/extensions/lib/browser-session.ts";
import { getBrowserCookiesForHosts, getLastBrowserCookieDiagnostic } from "../agent/extensions/pi-web-access/chrome-cookies.ts";

const temp = async (t, prefix) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
};

/** A Chrome profile whose one cookie is keyring-encrypted, with no secret-tool to read the key. */
async function fakeSignedInHome(t) {
  const home = await temp(t, "pi-fake-home-");
  const profile = path.join(home, ".config/google-chrome/Default");
  await fs.mkdir(profile, { recursive: true });
  const db = new DatabaseSync(path.join(profile, "Cookies"));
  db.exec("CREATE TABLE meta(key TEXT, value TEXT); INSERT INTO meta VALUES('version','24')");
  db.exec("CREATE TABLE cookies(host_key TEXT, name TEXT, value TEXT, path TEXT, expires_utc INTEGER, encrypted_value BLOB)");
  db.prepare("INSERT INTO cookies VALUES('example.test','sid','','/',0,?)").run(Buffer.concat([Buffer.from("v11"), Buffer.alloc(48, 7)]));
  db.close();
  const before = { HOME: process.env.HOME, PATH: process.env.PATH }, browsers = process.env.PLAYWRIGHT_BROWSERS_PATH;
  t.after(() => { Object.assign(process.env, before); if (browsers === undefined) delete process.env.PLAYWRIGHT_BROWSERS_PATH; });
  // Playwright's own Chromium is found under the real home (the weekly run uses it).
  process.env.PLAYWRIGHT_BROWSERS_PATH ??= path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache"), "ms-playwright");
  process.env.HOME = home;
  process.env.PATH = path.join(home, "no-programs");
  return home;
}

test("cookies that cannot be decrypted name the missing keyring tool", { skip: process.platform !== "linux" }, async t => {
  await fakeSignedInHome(t);
  const found = await getBrowserCookiesForHosts({ hosts: ["example.test"], browser: "chrome", allowExplicit: true });
  assert.equal(found, null);
  assert.match(getLastBrowserCookieDiagnostic(), /secret-tool is not installed/);
});

test("doctor lists secret-tool on Linux with an install line", () => {
  const probe = (exists) => probePrograms({
    platform: "linux", env: { HOME: "/tmp/doctor-home", PATH: "/usr/bin" }, manager: "apt",
    run: () => ({ ok: false, stdout: "" }), exists, readdir: () => [], nodeVersion: "v24.21.0",
  }).programs.find(program => program.id === "secret-tool");
  assert.deepEqual([probe(() => false).status, probe(() => false).install], ["missing", "sudo apt install -y libsecret-tools"]);
  assert.equal(probe(target => target === path.join("/usr/bin", "secret-tool")).status, "ready");
});

test("a batch that failed after a change is never reported as not completed", () => {
  const failure = browserFailure(Error("Timeout 100ms exceeded"), "batch:wait", "batch", undefined, { completed: 1, mutated: true });
  assert.equal(failure.outcome, "unknown; effects may have occurred");
  assert.equal(failure.stepsCompleted, 1);
  assert.match(failure.nextStep, /do not replay/);
  assert.equal(browserFailure(Error("Timeout"), "batch:wait", "batch", undefined, { completed: 0, mutated: false }).outcome, "not-completed");
});

function browserTool() {
  let tool;
  const hooks = {};
  registerBrowserSession({ registerTool: value => tool = value, on: (name, fn) => hooks[name] = fn });
  return { tool, hooks };
}

test("waits accept several matches and a failed batch says how far it got", { timeout: 90_000 }, async t => {
  const cwd = await temp(t, "pi-wait-");
  await fs.writeFile(path.join(cwd, "page.html"), "<!doctype html><title>Waits</title><button class=item hidden>one</button><button class=item>two</button><button class=item>three</button>");
  const { tool, hooks } = browserTool();
  let session;
  const call = async p => (await tool.execute("fixture", { session, ...p }, undefined, undefined, { cwd })).details;
  t.after(() => hooks.session_shutdown?.());
  const opened = await call({ action: "open", url: "page.html" });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  session = opened.session;
  assert.match((await call({ action: "close", session: undefined })).failure.nextStep, /close needs session/);
  for (const state of ["visible", "attached"]) {
    const waited = await call({ action: "wait", selector: ".item", state, timeoutMs: 2000 });
    assert.equal(waited.ok, true, `${state}: ${JSON.stringify(waited.failure)}`);
  }
  const stillShown = await call({ action: "wait", selector: ".item", state: "hidden", timeoutMs: 300 });
  assert.equal(stillShown.failure?.kind, "timeout", "hidden means no match is visible");
  const gone = await call({ action: "wait", selector: ".missing", state: "detached", timeoutMs: 300 });
  assert.equal(gone.ok, true);
  const batch = await call({ action: "batch", steps: [{ action: "click", selector: "text=two" }, { action: "wait", selector: ".missing", timeoutMs: 300 }] });
  assert.equal(batch.ok, false);
  assert.equal(batch.failure.outcome, "unknown; effects may have occurred");
  assert.equal(batch.failure.stepsCompleted, 1);
});

test("connectionMode:user says the browser sign-in was not imported", { timeout: 90_000, skip: process.platform !== "linux" }, async t => {
  // The default port may belong to the user's own browser: never attach to it from a test.
  if (await fetch("http://127.0.0.1:9222/json/version", { signal: AbortSignal.timeout(1000) }).then(() => true, () => false))
    return t.skip("a browser is listening on port 9222");
  const cwd = await temp(t, "pi-signin-");
  await fs.writeFile(path.join(cwd, "page.html"), "<!doctype html><title>Sign in</title>");
  await fakeSignedInHome(t);
  const { tool, hooks } = browserTool();
  t.after(() => hooks.session_shutdown?.());
  const opened = (await tool.execute("fixture", { action: "open", url: "page.html", connectionMode: "user", browser: "chrome", cookieHosts: ["example.test"] }, undefined, undefined, { cwd })).details;
  assert.equal(opened.ok, true, JSON.stringify(opened));
  assert.equal(opened.connectionMode, "isolated");
  assert.match(opened.signIn, /secret-tool is not installed/);
});

test("a screenshot over the attachment limit is re-encoded and says so", { timeout: 90_000 }, async t => {
  const cwd = await temp(t, "pi-shot-");
  await fs.writeFile(path.join(cwd, "noise.html"), `<!doctype html><title>Noise</title><style>body{margin:0}</style><canvas width=1280 height=800></canvas><script>
    const draw = document.querySelector("canvas").getContext("2d"), image = draw.createImageData(1280, 800);
    for (let i = 0; i < image.data.length; i++) image.data[i] = i % 4 === 3 ? 255 : Math.random() * 256;
    draw.putImageData(image, 0, 0);</script>`);
  const { tool, hooks } = browserTool();
  t.after(() => hooks.session_shutdown?.());
  const call = async p => tool.execute("fixture", p, undefined, undefined, { cwd, model: { input: ["image"] } });
  const opened = await call({ action: "open", url: "noise.html" });
  const shot = await call({ action: "screenshot", session: opened.details.session });
  assert.equal(shot.details.ok, true, JSON.stringify(shot.details.failure));
  assert.equal(shot.details.mimeType, "image/jpeg");
  assert.match(shot.details.reencoded, /over the attachment limit/);
  assert.match(shot.details.output, /\.jpg$/);
  assert.equal(shot.content.find(part => part.type === "image").mimeType, "image/jpeg");
});
