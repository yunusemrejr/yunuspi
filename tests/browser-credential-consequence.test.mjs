// Copying or reading a browser's sign-in stores needs the user's say. Only command text is
// analysed here; no profile is opened.
import assert from "node:assert/strict";
import os from "node:os";
import test from "node:test";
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
