// Copying or reading a browser's sign-in stores needs the user's say. Only command text is
// analysed here; no profile is opened.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { browserSignInConsequence } from "../agent/extensions/lib/command-consequence.ts";
import checkGate from "../agent/extensions/check-gate.ts";
import { assessShellMutation } from "../agent/extensions/filesystem-safety.ts";

const home = os.homedir();
// A blocked command is stricter than a question and counts as held.
const asks = command => /"level":"block"|"credentials"/.test(JSON.stringify(assessShellMutation(command, "/tmp/work", { HOME: home }) ?? null));

test("reading or copying browser sign-ins is a consequence", () => {
  for (const command of [
    'cp "$HOME/.config/google-chrome/Default/Cookies" /tmp/ck.db',
    "cp -r ~/.config/chromium /tmp/cprof",
    "cp -r ~/.config/BraveSoftware/Brave-Browser/Default /tmp/p",
    `cat "${home}/.config/microsoft-edge/Local State"`,
    "sqlite3 ~/.mozilla/firefox/ab12.default-release/cookies.sqlite .dump",
    "tar czf /tmp/f.tgz ~/.mozilla/firefox",
    'cd ~/.config/google-chrome/Default && cp "Login Data" /tmp/x',
    `python3 -c "open('${home}/.config/google-chrome/Profile 1/Web Data','rb')"`,
    "find ~/.mozilla/firefox -name key4.db -exec cp {} /tmp \;",
  ]) assert.ok(asks(command), command);
});

test("ordinary work near those names is not", () => {
  for (const command of [
    "ls ~/.config/google-chrome",
    "cat ~/.config/google-chrome/Default/Preferences",
    "cp ./Cookies /tmp/c",
    "grep -rn '.mozilla/firefox' src",
    "cp -r ~/.config/nvim /tmp/n",
    "rm -rf /tmp/cprof",
  ]) assert.ok(!asks(command), command);
});

const copiesOf = command => {
  const risk = assessShellMutation(command, "/tmp/work", { HOME: home });
  return [risk, ...risk?.also ?? []].flatMap(one => one?.consequence?.copies ?? []).map(places => places.at(-1));
};

test("the review names where a sign-in store was copied to", () => {
  assert.deepEqual(copiesOf('cp "$HOME/.config/google-chrome/Default/Cookies" /tmp/ck.db'), ["/tmp/ck.db"]);
  assert.deepEqual(copiesOf('cd ~/.config/google-chrome/Default && cp "Login Data" /tmp/x'), ["/tmp/x"]);
  assert.deepEqual(copiesOf("tar czf /tmp/f.tgz ~/.mozilla/firefox"), ["/tmp/f.tgz"]);
  assert.deepEqual(copiesOf(`cat "${home}/.config/microsoft-edge/Local State" > /tmp/state 2>/dev/null`), ["/tmp/state"]);
  assert.deepEqual(copiesOf("cp /tmp/fake.db ~/.config/chromium/Default/Cookies"), [], "writing into a profile leaves no copy to name");
});

test("the end note lists sign-in copies that still exist, after the command has run", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "yunuspi-signin-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const kept = path.join(dir, "kept.db"), removed = path.join(dir, "removed.db"), neverRan = path.join(dir, "never.db");
  for (const file of [kept, neverRan]) fs.writeFileSync(file, "fake");
  const handlers = {}, listeners = {}, sent = [];
  checkGate({
    on: (name, fn) => { (handlers[name] ??= []).push(fn); },
    events: { on: (name, fn) => { (listeners[name] ??= []).push(fn); } },
    sendMessage: message => sent.push(message.content),
  }, () => ({ root: null, remote: null, unpushed: null, liveSigns: [], cacheLayers: [] }));
  const announce = (toolCallId, file) => listeners["sign-in-copy"][0]({ toolCallId, copies: [[file]] });
  const ctx = { cwd: dir, hasPendingMessages: () => false, sessionManager: { getBranch: () => [], getSessionId: () => "fake-session" } };
  const fire = async (name, event) => { for (const fn of handlers[name] ?? []) await fn(event, ctx); };
  await fire("session_start", {});
  announce("a", kept); announce("b", removed); announce("refused", neverRan);
  for (const toolCallId of ["a", "b"]) await fire("tool_result", { toolName: "bash", toolCallId, input: { command: "true" }, content: [], isError: false });
  await fire("message_end", { message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Done." }] } });
  await fire("agent_settled", {});
  assert.equal(sent.length, 1);
  assert.match(sent[0], /Copies of browser sign-in stores .* still on disk: .*kept\.db\./);
  assert.doesNotMatch(sent[0], /removed\.db|never\.db/);
});

test("a relocated home keeps the same browser privacy and copy reporting", () => {
  const HOME = "/volumes/team (2)/example.name";
  const check = command => assessShellMutation(command, "/tmp/work", { HOME })?.consequence;
  const risk = check('cp "$HOME/.config/google-chrome/Default/Cookies" /tmp/example.db');
  assert.equal(risk?.kind, "credentials");
  assert.equal(risk.copies[0].at(-1), "/tmp/example.db");
  assert.equal(check(`cat "${HOME}/.config/microsoft-edge/Local State"`)?.kind, "credentials");
  assert.equal(check(`cat "${HOME}-old/.config/microsoft-edge/Local State"`), undefined);
  assert.equal(check('cat "$HOME/.config/google-chrome/Default/Preferences"'), undefined);
});

test("home recognition only consumes the prefix of each profile path", () => {
  for (const HOME of ["/", "/google-chrome", "/volumes/one/"]) {
    const profile = path.posix.join(HOME, ".config/google-chrome/Default/Cookies");
    assert.equal(assessShellMutation(`cat "${profile}"`, "/tmp/work", { HOME })?.consequence?.kind, "credentials");
    assert.equal(assessShellMutation(`cat "/other${profile}"`, "/tmp/work", { HOME }), undefined);
  }
});

test("custom Windows homes match drive and path case without folding Unix paths", () => {
  const file = "d:/profiles/alice/AppData/Local/Google/Chrome/User Data/Default/Cookies";
  const result = browserSignInConsequence("cp", [file, "D:/out"], [file], undefined, [], "D:\\Profiles\\Alice");
  assert.equal(result?.kind, "credentials");
  assert.equal(result.copies[0].at(-1), "D:/out");
  const unix = "/volumes/alice/.config/google-chrome/Default/Cookies";
  assert.equal(browserSignInConsequence("cat", [unix], [unix], undefined, [], "/volumes/Alice"), undefined);
});
