import * as path from "node:path";

export interface RecklessWarning {
  id: string;
  category: "shell" | "write" | "self-edit" | "peer";
  severity: "warn" | "high";
  hazard: string;
  saferAlternative: string;
  dedupeKey: string;
}

interface ShellWord {
  raw: string;
  text: string;
  quoted: boolean;
}

interface ShellSegment {
  words: ShellWord[];
  prevOp: string;
  nextOp: string;
}

const PROSE_OR_SEARCH_COMMANDS = new Set([
  "echo",
  "printf",
  "grep",
  "rg",
  "egrep",
  "fgrep",
  "ag",
  "ack",
]);

const WRAPPER_COMMANDS = new Set([
  "env",
  "command",
  "time",
  "nice",
  "nohup",
  "builtin",
  "sudo",
]);

const GIT_GLOBAL_VALUE_FLAGS = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--super-prefix",
  "--exec-path",
  "--config-env",
]);

const TEST_RUNNERS = new Set(["vitest", "jest"]);
const PACKAGE_EXEC_RUNNERS = new Set(["npx", "bunx", "pnpx"]);
const PACKAGE_MANAGERS = new Set(["npm", "pnpm", "yarn", "bun"]);
const TEST_FILE_PATH_RE = /(?:^|[/\\])(?:__tests__|__mocks__|fixtures?)(?:[/\\]|$)|\.(?:test|spec)\.[^/\\]+$/i;

function unquoteWord(raw: string): { text: string; quoted: boolean } {
  let out = "";
  let quote = "";
  let sawQuote = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === "\\" && quote !== "'") {
      if (raw[i + 1] === "\n") {
        i++;
        continue;
      }
      out += raw[i + 1] ?? "";
      i++;
      continue;
    }
    if (quote) {
      if (ch === quote) {
        quote = "";
      } else {
        out += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      sawQuote = true;
      continue;
    }
    out += ch;
  }
  return { text: out, quoted: sawQuote };
}

function splitShellSegments(command: string): ShellSegment[] {
  const rawTokens: Array<{ type: "op" | "word"; raw: string }> = [];
  let word = "";
  let quote = "";
  let subDepth = 0;
  let heredocEnd: string | undefined;
  let heredocStripTabs = false;
  let dropNextWord = false;

  const flush = () => {
    if (word) {
      if (dropNextWord) dropNextWord = false;
      else rawTokens.push({ type: "word", raw: word });
      word = "";
    }
  };

  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (ch === "\\" && quote !== "'") {
      if (command[i + 1] === "\n") {
        i++;
        continue;
      }
      word += ch + (command[i + 1] ?? "");
      i++;
      continue;
    }
    if (quote) {
      word += ch;
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      word += ch;
      continue;
    }
    if (ch === "$" && command[i + 1] === "(") {
      subDepth++;
      word += "$(";
      i++;
      continue;
    }
    if (subDepth > 0) {
      if (ch === "(") subDepth++;
      else if (ch === ")") subDepth--;
      word += ch;
      continue;
    }
    if (ch === "#" && !word) {
      while (i < command.length && command[i] !== "\n") i++;
      i--;
      continue;
    }
    if (ch === "<" && command[i + 1] === "<" && command[i + 2] !== "<") {
      flush();
      i += 2;
      let stripTabs = false;
      if (command[i] === "-") {
        stripTabs = true;
        i++;
      }
      while (i < command.length && (command[i] === " " || command[i] === "\t")) i++;
      let delim = "";
      while (i < command.length && !/[\s;|&()<>]/.test(command[i])) {
        delim += command[i++];
      }
      i--;
      const stripped = unquoteWord(delim).text;
      if (stripped) {
        heredocEnd = stripped;
        heredocStripTabs = stripTabs;
      }
      continue;
    }
    if (ch === "\n") {
      flush();
      rawTokens.push({ type: "op", raw: "\n" });
      if (heredocEnd) {
        let restStart = i + 1;
        while (restStart < command.length) {
          const nl = command.indexOf("\n", restStart);
          const line = (nl === -1 ? command.slice(restStart) : command.slice(restStart, nl)).replace(/\r$/, "");
          const candidate = heredocStripTabs ? line.replace(/^\t+/, "") : line;
          if (candidate === heredocEnd) {
            i = nl === -1 ? command.length : nl;
            heredocEnd = undefined;
            heredocStripTabs = false;
            break;
          }
          if (nl === -1) {
            i = command.length;
            heredocEnd = undefined;
            heredocStripTabs = false;
            break;
          }
          restStart = nl + 1;
        }
      }
      continue;
    }
    if (ch === ">" || ch === "<" || (ch === "&" && command[i + 1] === ">")) {
      if (ch !== "&" && /^\d+$/.test(word)) word = "";
      else flush();
      if (ch === "&") {
        i += command[i + 2] === ">" ? 2 : 1;
      } else if (command[i + 1] === ch || command[i + 1] === "&") {
        if (ch === "<" && command[i + 1] === "<" && command[i + 2] === "<") i += 2;
        else i += 1;
      }
      dropNextWord = true;
      continue;
    }
    if (/[;|&()]/.test(ch)) {
      flush();
      dropNextWord = false;
      let op = ch;
      if ((ch === "|" || ch === "&") && command[i + 1] === ch) {
        op += command[++i];
      } else if (ch === "|" && command[i + 1] === "&") {
        op += command[++i];
      }
      rawTokens.push({ type: "op", raw: op });
      continue;
    }
    if (/\s/.test(ch)) {
      flush();
      continue;
    }
    word += ch;
  }
  flush();

  const segments: ShellSegment[] = [];
  let current: ShellWord[] = [];
  let prevOp = "";

  for (const tok of rawTokens) {
    if (tok.type === "op") {
      if (current.length > 0) {
        segments.push({ words: current, prevOp, nextOp: tok.raw });
        current = [];
      }
      prevOp = tok.raw;
    } else {
      const { text, quoted } = unquoteWord(tok.raw);
      current.push({ raw: tok.raw, text, quoted });
    }
  }
  if (current.length > 0) {
    segments.push({ words: current, prevOp, nextOp: "" });
  }
  return segments;
}

function unwrapCommand(words: ShellWord[]): { cmd: string; args: ShellWord[] } | undefined {
  let idx = 0;
  while (idx < words.length) {
    const w = words[idx];
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w.raw)) {
      idx++;
      continue;
    }
    const base = path.basename(w.text);
    if (WRAPPER_COMMANDS.has(base)) {
      idx++;
      if (base === "env") {
        while (idx < words.length) {
          const wt = words[idx].text;
          if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(wt)) {
            idx++;
            continue;
          }
          if (wt === "-u" || wt === "-C" || wt === "-S" || wt === "--unset" || wt === "--chdir" || wt === "--split-string") {
            idx += 2;
            continue;
          }
          if (wt.startsWith("-")) {
            idx++;
            continue;
          }
          break;
        }
      } else if (base === "nice") {
        while (idx < words.length && words[idx].text.startsWith("-")) {
          const wt = words[idx].text;
          idx += (wt === "-n" || wt === "--adjustment") ? 2 : 1;
        }
      } else if (base === "sudo") {
        while (idx < words.length && words[idx].text.startsWith("-")) {
          const wt = words[idx].text;
          if (wt === "--") {
            idx++;
            break;
          }
          idx += /^-(?:u|g|p|C|D|R|T|U|c|h|r|t)$/.test(wt) || /^--(?:user|group|prompt|close-from|chdir|chroot|command-timeout|other-user|login-class|host|role|type)$/.test(wt) ? 2 : 1;
        }
      }
      continue;
    }
    if (base === "timeout") {
      idx++;
      while (idx < words.length && words[idx].text.startsWith("-")) {
        const wt = words[idx].text;
        idx += (wt === "-k" || wt === "-s" || wt === "--kill-after" || wt === "--signal") ? 2 : 1;
      }
      if (idx < words.length) idx++;
      continue;
    }
    return { cmd: base, args: words.slice(idx + 1) };
  }
  return undefined;
}

function hasShortFlag(token: ShellWord, flagChar: string): boolean {
  return (
    !token.quoted &&
    token.text.startsWith("-") &&
    !token.text.startsWith("--") &&
    token.text.length > 1 &&
    token.text.slice(1).includes(flagChar)
  );
}

function isTestCommand(cmd: string, args: ShellWord[]): boolean {
  const texts = args.map((a) => a.text);
  if (TEST_RUNNERS.has(cmd)) return true;
  if (PACKAGE_EXEC_RUNNERS.has(cmd) && texts.some((t) => TEST_RUNNERS.has(path.basename(t)))) return true;
  if (cmd === "node" && texts.includes("--test")) return true;
  if (cmd === "pytest" || ((cmd === "python" || cmd === "python3") && texts[0] === "-m" && texts[1] === "pytest")) {
    return true;
  }
  if ((cmd === "cargo" || cmd === "go") && texts[0] === "test") return true;
  if (PACKAGE_MANAGERS.has(cmd)) {
    const firstNonFlag = texts.find((t) => !t.startsWith("-"));
    if (firstNonFlag === "test" || (cmd === "npm" && firstNonFlag === "t")) return true;
    if (firstNonFlag === "run" && texts.some((t) => t === "test" || t.startsWith("test:"))) return true;
  }
  return false;
}

function detectGitHookBypass(args: ShellWord[]): boolean {
  let idx = 0;
  while (idx < args.length) {
    const t = args[idx].text;
    if (!t.startsWith("-")) break;
    if (GIT_GLOBAL_VALUE_FLAGS.has(t)) {
      idx += 2;
      continue;
    }
    idx++;
  }
  const sub = args[idx]?.text;
  if (sub !== "commit" && sub !== "push") return false;

  const subArgs = args.slice(idx + 1);
  let skipNextValue = false;
  for (const arg of subArgs) {
    if (skipNextValue) {
      skipNextValue = false;
      continue;
    }
    if (arg.text === "--") break;
    if (arg.quoted) continue;
    if (arg.text === "-m" || arg.text === "--message" || arg.text === "-F" || arg.text === "--file" || arg.text === "-c" || arg.text === "-C") {
      skipNextValue = true;
      continue;
    }
    if (/^-[mFcCSut]/.test(arg.text)) continue;
    if (arg.text === "--no-verify") return true;
    if (sub === "commit" && (arg.text === "-n" || hasShortFlag(arg, "n"))) return true;
  }
  return false;
}

function detectWorldWritableChmod(args: ShellWord[]): boolean {
  let hasRecursive = false;
  let hasWorldWritableMode = false;
  let pastOptions = false;
  for (const arg of args) {
    if (!pastOptions && arg.text === "--") {
      pastOptions = true;
      continue;
    }
    if (!pastOptions && !arg.quoted && (arg.text === "--recursive" || hasShortFlag(arg, "R"))) {
      hasRecursive = true;
      continue;
    }
    if (/^(?:[^,]*,)?(?:0*777|a[+=]rwx|(?:[ug]*o|a)\+[rwx]*w[rwx]*)(?:,.*)?$/.test(arg.text)) {
      hasWorldWritableMode = true;
    }
  }
  return hasRecursive && hasWorldWritableMode;
}

function detectDockerMassPrune(args: ShellWord[]): boolean {
  const nonFlags = args.filter((a) => !a.text.startsWith("-")).map((a) => a.text);
  if (nonFlags[0] === "volume" && nonFlags[1] === "prune") return true;
  if (nonFlags[0] === "system" && nonFlags[1] === "prune") {
    return args.some((a) => !a.quoted && (a.text === "--all" || hasShortFlag(a, "a")));
  }
  return false;
}

const isSedInplaceFlag = (t: string): boolean =>
  t === "--in-place" || t.startsWith("--in-place=") || /^-[a-zA-Z]*i/.test(t);

function xargsSubcommand(texts: string[]): { subCmd: string; subArgs: string[] } | undefined {
  let i = 0;
  while (i < texts.length) {
    const t = texts[i];
    if (t === "--") {
      i++;
      break;
    }
    if (!t.startsWith("-")) break;
    if (/^-[0-9a-zA-Z]*[nPLIdas]$/.test(t) || /^--(?:max-args|max-procs|max-lines|delimiter|arg-file|max-chars|process-slot-var)$/.test(t)) {
      i += 2;
      continue;
    }
    i++;
  }
  if (i >= texts.length) return undefined;
  return { subCmd: path.basename(texts[i]), subArgs: texts.slice(i + 1) };
}

function detectMassInplaceRewrite(cmd: string, args: ShellWord[]): boolean {
  const texts = args.map((a) => a.text);
  if (cmd === "find") {
    for (let i = 0; i < texts.length; i++) {
      if (texts[i] === "-exec" || texts[i] === "-execdir") {
        const subCmd = path.basename(texts[i + 1] ?? "");
        const rest = texts.slice(i + 2);
        const end = rest.findIndex((t) => t === ";" || t === "+");
        const subArgs = end === -1 ? rest : rest.slice(0, end);
        if (subCmd === "sed" && subArgs.some(isSedInplaceFlag)) {
          return true;
        }
        if (subCmd === "perl" && hasPerlPiFlags(subArgs)) return true;
      }
    }
    return false;
  }
  if (cmd === "xargs") {
    const sub = xargsSubcommand(texts);
    if (!sub) return false;
    if (sub.subCmd === "sed" && sub.subArgs.some(isSedInplaceFlag)) return true;
    if (sub.subCmd === "perl" && hasPerlPiFlags(sub.subArgs)) return true;
    return false;
  }
  if (cmd === "perl" && hasPerlPiFlags(texts)) {
    const targets = extractPerlTargets(args);
    return targets.length >= 2 || targets.some((t) => /[*?[\]]/.test(t));
  }
  return false;
}

function hasPerlPiFlags(texts: string[]): boolean {
  let hasP = false;
  let hasI = false;
  let skipNext = false;
  for (const t of texts) {
    if (skipNext) {
      skipNext = false;
      continue;
    }
    if (t === "--") break;
    if (!t.startsWith("-") || t.startsWith("--")) continue;
    if (/^-[eEIMmFCDx]/.test(t)) {
      if (t.length === 2) skipNext = true;
      continue;
    }
    const body = t.slice(1);
    for (let j = 0; j < body.length; j++) {
      const ch = body[j];
      if (ch === "p") hasP = true;
      else if (ch === "i") {
        hasI = true;
        break;
      } else if (ch === "e" || ch === "E") {
        if (j === body.length - 1) skipNext = true;
        break;
      }
    }
  }
  return hasP && hasI;
}

function extractPerlTargets(args: ShellWord[]): string[] {
  const targets: string[] = [];
  let skipNext = false;
  let afterDoubleDash = false;
  for (const arg of args) {
    if (skipNext) {
      skipNext = false;
      continue;
    }
    if (!afterDoubleDash) {
      if (arg.text === "--") {
        afterDoubleDash = true;
        continue;
      }
      if (/^-[a-zA-Z]*[eE]$/.test(arg.text) || arg.text === "-I" || arg.text === "-M" || arg.text === "-m") {
        skipNext = true;
        continue;
      }
      if (arg.text.startsWith("-")) continue;
    }
    targets.push(arg.text);
  }
  return targets;
}

function hasKillSignalNine(args: ShellWord[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const t = args[i].text;
    if (t === "-9" || t === "-KILL" || t === "-SIGKILL") return true;
    if (t === "-s" && /^(?:9|KILL|SIGKILL)$/i.test(args[i + 1]?.text ?? "")) return true;
  }
  return false;
}

export function detectRecklessShellCommand(command: string, _cwd?: string): RecklessWarning[] {
  if (!command || !command.trim()) return [];
  const segments = splitShellSegments(command);
  const warnings: RecklessWarning[] = [];
  const seenIds = new Set<string>();

  const push = (w: RecklessWarning) => {
    if (seenIds.has(w.id)) return;
    seenIds.add(w.id);
    warnings.push(w);
  };

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const parsed = unwrapCommand(seg.words);
    if (!parsed) continue;
    const { cmd, args } = parsed;

    if (PROSE_OR_SEARCH_COMMANDS.has(cmd)) continue;

    if (cmd === "git" && detectGitHookBypass(args)) {
      push({
        id: "hook-bypass",
        category: "shell",
        severity: "high",
        hazard: "Bypasses git hooks with --no-verify/-n.",
        saferAlternative: "Run hooks normally and fix any reported check failures instead.",
        dedupeKey: "shell:hook-bypass",
      });
    }

    if (cmd === "chmod" && detectWorldWritableChmod(args)) {
      push({
        id: "world-writable-chmod",
        category: "shell",
        severity: "high",
        hazard: "Recursively sets world-writable permissions (777 / a+rwx / o+w).",
        saferAlternative: "Grant least-privilege permissions (e.g., 755/644 or u+rwX,go+rX) on explicit targets.",
        dedupeKey: "shell:world-writable-chmod",
      });
    }

    if (cmd === "docker" && detectDockerMassPrune(args)) {
      push({
        id: "docker-mass-prune",
        category: "shell",
        severity: "high",
        hazard: "Prunes all unused Docker images or volumes globally.",
        saferAlternative: "Remove only explicit container/image/volume IDs or inspect with `docker system df` first.",
        dedupeKey: "shell:docker-mass-prune",
      });
    }

    if (isTestCommand(cmd, args)) {
      const nextSeg = segments[i + 1];
      const nextParsed = nextSeg ? unwrapCommand(nextSeg.words) : undefined;
      const masksWithOrTrue =
        seg.nextOp === "||" &&
        (nextParsed?.cmd === "true" || nextParsed?.cmd === ":");
      const masksNoTests = args.some((a) => !a.quoted && a.text === "--passWithNoTests");
      if (masksWithOrTrue || masksNoTests) {
        push({
          id: "masked-test-failure",
          category: "shell",
          severity: "warn",
          hazard: "Masks test failures (`|| true` / `|| :` / `--passWithNoTests`).",
          saferAlternative: "Run the test command without silencing non-zero exit codes.",
          dedupeKey: "shell:masked-test-failure",
        });
      }
    }

    if (detectMassInplaceRewrite(cmd, args)) {
      push({
        id: "mass-inplace-rewrite",
        category: "shell",
        severity: "warn",
        hazard: "Performs bulk in-place file rewriting via find/xargs sed -i or perl -pi.",
        saferAlternative: "Preview matched files first or use targeted edits on explicit paths.",
        dedupeKey: "shell:mass-inplace-rewrite",
      });
    }

    if (
      (cmd === "kill" && hasKillSignalNine(args) && args.some((a) => a.text === "-1")) ||
      (cmd === "killall" && hasKillSignalNine(args))
    ) {
      push({
        id: "process-wide-kill",
        category: "shell",
        severity: "high",
        hazard: "Sends SIGKILL (-9) across broad or process-wide targets (`kill -9 -1` / `killall -9`).",
        saferAlternative: "Target a specific verified PID with SIGTERM first.",
        dedupeKey: "shell:process-wide-kill",
      });
    }
  }

  return warnings;
}

const PRIVATE_KEY_RE = new RegExp(
  "-----BEGIN " + "(?:RSA |EC |OPENSSH )?PRIVATE KEY-----",
);
const HARDCODED_TOKEN_RE =
  /(?:API_KEY|SECRET_KEY|ACCESS_TOKEN|PRIVATE_KEY)\s*[:=]\s*["']?(?:sk-|ghp_|gho_|AKIA)[A-Za-z0-9_-]{12,}/;

export function detectRecklessWrite(
  filePath: string,
  content: string,
  options?: { existingBytes?: number; cwd?: string },
): RecklessWarning[] {
  const warnings: RecklessWarning[] = [];
  const normalizedPath = filePath || "<unknown>";

  if (
    options?.existingBytes !== undefined &&
    options.existingBytes >= 512 &&
    content.trim().length === 0
  ) {
    warnings.push({
      id: "blank-overwrite",
      category: "write",
      severity: "high",
      hazard: `Overwrites existing ${options.existingBytes}-byte file (${normalizedPath}) with empty content.`,
      saferAlternative: "Use `edit` for targeted changes or verify before truncating the file.",
      dedupeKey: `write:blank-overwrite:${normalizedPath}`,
    });
  }

  if (
    !TEST_FILE_PATH_RE.test(normalizedPath) &&
    (PRIVATE_KEY_RE.test(content) || HARDCODED_TOKEN_RE.test(content))
  ) {
    warnings.push({
      id: "hardcoded-secret",
      category: "write",
      severity: "high",
      hazard: `Writes a credential or private key literal into ${normalizedPath}.`,
      saferAlternative: "Read secrets from environment variables or a secret store instead of committing literals.",
      dedupeKey: `write:hardcoded-secret:${normalizedPath}`,
    });
  }

  return warnings;
}

export function formatRecklessWarnings(
  warnings: readonly RecklessWarning[],
  maxChars = 480,
): string {
  if (!warnings.length || maxChars <= 0) return "";
  const header = "[Reckless-Action Warning]";
  const lines = [header];
  for (const w of warnings) {
    lines.push(`- (${w.severity}) ${w.hazard} Safer: ${w.saferAlternative}`);
  }
  const joined = lines.join("\n");
  if (joined.length <= maxChars) return joined;
  if (maxChars <= 3) return joined.slice(0, maxChars);
  return joined.slice(0, maxChars - 3).trimEnd() + "...";
}
