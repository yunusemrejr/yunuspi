/**
 * Bash routing classifier — pure, I/O-free policy for the bash-router hook.
 *
 * Goal: route common *simple* shell forms to the structured tools that already
 * exist (read/grep/find/git_info/http_request), so small models avoid quoting,
 * escaping and flag recall.
 *
 * Safety contract:
 *  - Only single, simple commands are classified. Anything with an unquoted
 *    operator (| & ; < > ` $ ( )) or a newline is left to bash untouched.
 *  - One leading `cd <dir> &&` and/or `timeout <n>` is peeled before
 *    classification, because `cd /tmp && curl …` defeated every rule in a
 *    shell-heavy session; matches on a peeled command are always advisory
 *    (cwd/timeout semantics stay with bash, so they never block).
 *  - Heredocs and redirect writes are matched only for a short advisory hint.
 *  - `escalate` rules may become a block on repeat (owned by bash-router.ts);
 *    `annotate` rules only add a one-line hint to the tool result.
 *  - Replacement strings are literal, copyable tool calls; they never contain
 *    shell syntax and never echo credentials.
 */

const METACHARS = "|&;<>()`$";

/** True when the command is a single simple command with no unquoted operators. */
export function isSimpleCommand(command: string): boolean {
  let quote: string | null = null;
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (quote) {
      if (c === "\\" && quote !== "'") { i++; continue; }
      if (c === quote) quote = null;
      continue;
    }
    if (c === "'" || c === '"') { quote = c; continue; }
    if (c === "\\") { i++; continue; }
    if (METACHARS.includes(c) || c === "\n" || c === "\r") return false;
  }
  return quote === null;
}

/** Tokenize a simple command, honoring quotes. Returns null when not simple. */
export function tokenizeSimple(command: string): string[] | null {
  if (!isSimpleCommand(command)) return null;
  const tokens: string[] = [];
  let cur = "";
  let quote: string | null = null;
  let started = false;
  const push = () => { if (started) { tokens.push(cur); cur = ""; started = false; } };
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (quote) {
      if (c === "\\" && quote !== "'") { i++; if (i < command.length) cur += command[i]; continue; }
      if (c === quote) { quote = null; continue; }
      cur += c; continue;
    }
    if (c === "'" || c === '"') { quote = c; started = true; continue; }
    if (c === "\\") { i++; if (i < command.length) { cur += command[i]; started = true; } continue; }
    if (c === " " || c === "\t") { push(); continue; }
    cur += c; started = true;
  }
  push();
  return tokens.length ? tokens : null;
}

/** Literal JSON argument text for a copyable replacement call. */
function call(tool: string, args: Record<string, unknown>): string {
  return `${tool} ${JSON.stringify(args)}`;
}

/** True when a command starts with `cd <dir> &&` and <dir> is the cwd. */
export function redundantCdPrefix(command: string, cwd: string): boolean {
  const match = /^\s*cd\s+("[^"]+"|'[^']+'|\S+)\s*&&/.exec(command);
  if (!match) return false;
  const target = match[1].replace(/^["']|["']$/g, "").replace(/\/+$/, "");
  return target === cwd.replace(/\/+$/, "") || target === ".";
}

/**
 * `curl -s URL | python3 -c "...json.load(sys.stdin)..."` failing with
 * "Expecting value: line 1 column 1" means curl produced no JSON (server not
 * listening yet, HTTP error body, timeout). Name that cause once instead of
 * leaving the agent to debug the Python traceback.
 */
export function emptyJsonPipeHint(command: unknown, content: unknown): string | null {
  if (typeof command !== "string" || !/\bcurl\b[^|]*\|\s*(?:python\d?(?:\.\d+)?\s+-c|jq\b)/.test(command)) return null;
  const text = Array.isArray(content) ? content.map((part: any) => typeof part?.text === "string" ? part.text : "").join("\n") : String(content ?? "");
  if (!/Expecting value: line 1 column 1 \(char 0\)|JSONDecodeError|jq: error \(at <stdin>:0\)|parse error: Invalid numeric literal at line 1, column 1/.test(text)) return null;
  return "curl delivered empty or non-JSON output to the JSON parser (server not ready, HTTP error page, or timeout); the parser traceback is a symptom. Check the endpoint first with `curl -sS --fail-with-body -m 10 -o /tmp/out.json -w '%{http_code}' URL`, wait for readiness, then parse the saved file.";
}

/**
 * Detect a signal tool whose `-f` pattern also matches the invoking shell's own
 * command line. `pkill -f chrome` cannot exclude the `bash -c '...pkill -f
 * chrome...'` process it runs in, so it kills its own shell (observed exit 137).
 * The bracket form `pkill -f '[c]hrome'` keeps the pattern from appearing
 * literally in the command line and is the copyable safe replacement.
 */
export function selfMatchingSignal(command: string): { reason: string; replacement: string; rewritten?: string } | null {
  // Only pgrep: a terminating pkill is blocked by host-operation safety with
  // the owned-task path, so a self-match advisory there is noise.
  if (typeof command !== "string" || !/\bpgrep\b/.test(command)) return null;
  const invocations = command.matchAll(/(?:^|[;&|]\s*|\bthen\s+|\bdo\s+|\$\(\s*)(?:\S*\/)?(pgrep)\b([^\n;&|)]*)/gi);
  for (const match of invocations) {
    const tool = match[1];
    // Redirections are not pgrep arguments; `2>/dev/null` is not a pattern.
    const argText = match[2].replace(/\s*(?:\d|&)?>>?\s*\S+/g, " ").trim();
    const args = tokenizeSimple(argText) ?? argText.split(/\s+/).filter(Boolean);
    const hasFullMatch = args.some((a) => a === "-f" || /^-[A-Za-z]*f$/.test(a) || a === "--full");
    if (!hasFullMatch) continue;
    const pattern = args.findLast((a) => !a.startsWith("-"));
    if (!pattern) continue;
    const literal = pattern.replace(/^['"]|['"]$/g, "");
    // A bracket expression (e.g. [c]hrome) does not appear literally, so pkill
    // cannot match the shell command line that contains it. Anything else does.
    if (/\[[^\]]*\]/.test(literal)) continue;
    if (!command.includes(literal)) continue;
    const escaped = literal.length > 0 ? `[${literal[0]}]${literal.slice(1)}` : literal;
    // The bracket form matches the same processes, so a plain pattern is
    // rewritten in place instead of spending a turn on a refusal. Patterns
    // whose first character is regex syntax or that carry quotes are not.
    const start = match.index! + match[0].length - match[2].length;
    let at = command.indexOf(pattern, start), end = at + pattern.length;
    if (at > 0 && /['"]/.test(command[at - 1]) && command[end] === command[at - 1]) { at--; end++; }
    const rewritten = /^[A-Za-z0-9_]/.test(literal) && !/['"\\$`]/.test(literal)
      && at >= start && end <= start + match[2].length
      ? `${command.slice(0, at)}'${escaped}'${command.slice(end)}` : undefined;
    return {
      reason: `\`${tool} -f ${literal}\` also matches this shell's own command line and can terminate the command (exit 137). Use the bracket form so the pattern is not literal in the command line.`,
      replacement: `${tool} -f '${escaped}'`,
      rewritten,
    };
  }
  return null;
}

/** A background task's exit arrives later as a notification: `render.sh … | tail -60` reported exit 0
 * for a crashed render because the pipeline returned tail's status. Prefix pipefail to a command that
 * ends in a tail filter. tail reads all its input, so pipefail cannot add a broken-pipe failure (a
 * trailing head can, and is left alone). Undefined when nothing changes. */
export function observableBackgroundExit(command: unknown): string | undefined {
  if (typeof command !== "string" || /\bset -o pipefail\b/.test(command)) return undefined;
  return /\|\s*tail(?:\s+-[nc]\s*\+?\d+|\s+-\d+)?\s*$/.test(command) ? `set -o pipefail; ${command}` : undefined;
}
