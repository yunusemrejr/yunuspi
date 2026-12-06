/**
 * Check evidence: which commands prove a code change, which files are code or
 * something people look at, and the ledger that says what has not been checked
 * or looked at yet. Shared: the check gate (check-gate.ts) and the goal's
 * verification (task-state/ingest.ts) read the same tool list here. The only
 * I/O is a bounded read of a test file a command names, to see what it covers.
 */
import { closeSync, openSync, readSync, statSync } from "node:fs";
import { posix, resolve } from "node:path";

/** Extensions that count as code. */
const CODE_EXT = new Set(("ts tsx js jsx mjs cjs mts cts py pyw go rs java kt kts scala c h cc cpp cxx hpp hh cs fs rb php pl pm lua sh bash zsh fish ps1 swift m mm dart ex exs erl hs clj sql r jl zig nim vue svelte astro gd").split(" "));
/** Files people see when they open the result. */
const VISIBLE_EXT = new Set(("html htm css scss sass less jsx tsx vue svelte astro svg twig erb hbs ejs pug njk liquid mustache pptx docx odp odt key").split(" "));
/** Folders whose pages are test fixtures, documentation or mail templates: nobody opens them as the product. */
const NOT_UI_DIR = new Set(["test", "tests", "__tests__", "fixture", "fixtures", "__fixtures__", "__snapshots__", "email", "emails", "mail"]);
const NOT_UI_FILE = /\.(?:test|spec|fixture)\./i;
const EXCLUDED_DIR = new Set(["node_modules", "dist", "build", "out", ".git", "__pycache__", "vendor", "target", ".cache", ".venv", "venv", "coverage"]);
const IMAGE_FILE = /\.(?:png|jpe?g|webp|gif)$/i;

const extensionOf = (file: string) => /\.([A-Za-z0-9]+)$/.exec(file)?.[1]?.toLowerCase() ?? "";

/** Path as the project sees it: relative to cwd when inside it, so a project that lives under a folder named `build` is not excluded. */
function projectPath(file: string, cwd?: string): string {
	const normal = file.replaceAll("\\", "/");
	const root = cwd?.replaceAll("\\", "/").replace(/\/+$/, "");
	return root && normal.startsWith(`${root}/`) ? normal.slice(root.length + 1) : normal;
}

function excluded(file: string, cwd?: string): boolean {
	const path = projectPath(file, cwd);
	return path.startsWith("/tmp/") || path.split("/").some(part => EXCLUDED_DIR.has(part)) || /\.min\./.test(path.split("/").at(-1) ?? "");
}

export const isCodeFile = (file: string, cwd?: string): boolean => CODE_EXT.has(extensionOf(file)) && !excluded(file, cwd);

/** A page, component or stylesheet of the product: not a test fixture or a mail template (a docs/ site is a real page). */
export function isVisibleFile(file: string, cwd?: string): boolean {
	if (!VISIBLE_EXT.has(extensionOf(file)) || excluded(file, cwd)) return false;
	const parts = projectPath(file, cwd).split("/");
	const folders = parts.slice(0, -1).map(part => part.toLowerCase());
	return !(NOT_UI_FILE.test(parts.at(-1) ?? "") || folders.some(part => NOT_UI_DIR.has(part)) || /(?:^|\/)templates\/emails?(?:\/|$)/.test(folders.join("/")));
}
export const isImageFile = (file: string): boolean => IMAGE_FILE.test(file);

// ---------- commands ----------

/**
 * Segments of a shell command split on `&&`, `||`, `;`, `|` and newline outside quotes.
 * `exitMasked` when anything but `&&` joins two of them: the exit status then belongs to
 * a later command (`npm test; echo done`, `npm test || true`, `pytest | tail`), not to the check.
 * `joins[i]` is the operator after segment i.
 */
export function commandSegments(command: string): { segments: string[]; exitMasked: boolean; joins: string[] } {
	const parts: { text: string; join: string }[] = [];
	let current = "", quote = "";
	const cut = (join: string) => { parts.push({ text: current.trim(), join }); current = ""; };
	for (let at = 0; at < command.length; at++) {
		const char = command[at];
		if (quote) { current += char; if (char === "\\" && quote === '"') current += command[++at] ?? ""; else if (char === quote) quote = ""; continue; }
		if (char === "\\") { current += char + (command[++at] ?? ""); continue; }
		if (char === '"' || char === "'") { quote = char; current += char; continue; }
		if (char === "&" && command[at + 1] === "&" || char === "|" && command[at + 1] === "|") { cut(char + char); at++; continue; }
		if (char === ";" || char === "\n" || char === "|") { cut(char); continue; }
		current += char;
	}
	cut("");
	const kept = parts.filter(part => part.text);
	return { segments: kept.map(part => part.text), exitMasked: kept.slice(0, -1).some(part => part.join !== "&&"), joins: kept.map(part => part.join) };
}

/** The command a segment runs, without the harmless wrappers in front of it. */
export function peelWrappers(segment: string): string {
	let text = segment.trim();
	for (let guard = 0; guard < 12; guard++) {
		const next = text
			.replace(/^[A-Za-z_]\w*=(?:"[^"]*"|'[^']*'|\S*)\s+/, "")
			.replace(/^timeout\s+(?:-\S+\s+)*\d+(?:\.\d+)?[smhd]?\s+/, "")
			.replace(/^nice\s+(?:-n\s*-?\d+\s+|-\d+\s+)?/, "")
			.replace(/^env\s+(?:-i\s+)?/, "")
			.replace(/^(?:time|command)\s+/, "");
		if (next === text) break;
		text = next.trim();
	}
	return text;
}

const EXT_PATTERN = [...CODE_EXT].join("|");
const EXEC = String.raw`(?:\S*\/)?`;
const NOT_A_RUN = /(?:^|\s)(?:--help|--version)(?:\s|$)/;
const CHECK_TOOLS: RegExp[] = [
	// JS and TS
	/^(?:npm|pnpm|yarn|bun) (?:test|t)\b/,
	/^(?:npm|pnpm|yarn|bun) run [\w:.-]*(?:test|build|check|lint|typecheck|tsc|verify|e2e|ci|smoke)[\w:.-]*/,
	/^(?:npx|pnpm dlx|bunx|pnpm exec|yarn) (?:-\S+ )*(?:tsc|vitest|jest|mocha|playwright|eslint|biome|ava|tap|astro check|svelte-check|vue-tsc)\b/,
	new RegExp(`^${EXEC}(?:tsc|vitest|jest|mocha|eslint|biome|vue-tsc|svelte-check)\\b`),
	/^node (?:(?:--(?:import|require|loader|experimental-loader|env-file)|-r)[ =]\S+ |-{1,2}[\w-]+(?:=\S+)? )*(?:--test|--check|-c)\b/,
	/^deno (?:test|check|lint)\b/,
	/^bun test\b/,
	// Python
	new RegExp(`^${EXEC}pytest\\b`),
	/^python[0-9.]* (?:-[A-Za-z]+ )*-m (?:pytest|unittest|py_compile|compileall|mypy|ruff|pyflakes|doctest|pylint)\b/,
	new RegExp(`^${EXEC}(?:mypy|ruff|pyright|flake8|pylint|tox|nox)\\b`),
	/^(?:uv|poetry|pipenv|hatch) run (?:pytest|python|mypy|ruff)\b/,
	// Other toolchains
	/^go (?:test|build|vet|run)\b/,
	/^cargo (?:test|check|build|clippy|run|nextest)\b/,
	/^make(?: -\S+)*(?: (?:test|check|build|all|lint|ci)\b|\s*$)/,
	/^(?:cmake --build|ctest|ninja)\b/,
	/^(?:\.\/)?gradlew? (?:test|build|check)\b/,
	/^mvn (?:test|verify|package|compile)\b/,
	/^dotnet (?:test|build|run)\b/,
	/^swift (?:build|test)\b/,
	/^php -l\b/,
	new RegExp(`^${EXEC}phpunit\\b`),
	/^composer (?:test|run-script test)\b/,
	/^(?:bundle exec )?(?:rspec|rake test)\b/,
	/^mix test\b/,
	/^shellcheck\b/,
	/^(?:ba|z)?sh -n\b/,
	/^zig build\b/,
	/^(?:flutter|dart) test\b/,
	/^docker (?:build|compose (?:build|up|run))\b/,
];

/** One command step that is a test, build, type check, lint or similar tool run. Used by the goal's verification as well. */
export function isCheckToolStep(step: string): boolean {
	const text = peelWrappers(step);
	return !NOT_A_RUN.test(text) && CHECK_TOOLS.some(pattern => pattern.test(text));
}

const INTERPRETER = /^(?:python[0-9.]*|node|tsx|ts-node|bash|sh|zsh|ruby|php|perl|lua|Rscript|deno run|bun(?: run)?)\s/;
const ONE_LINER = /^(?:python[0-9.]*|node)\s(?:\S+\s)*?-[cep]\s/;
const CHECK_NAMED_PATH = /^(?:\.{0,2}\/)?(?:[\w.-]+\/)+[\w.-]*(?:test|check|verify|lint|build|smoke|selftest)[\w.-]*$/;
const LOCAL_SERVICE = /(?:^|[\s"'])(?:https?:\/\/)?(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?:[:/\s"']|$)/;

/** The program run on its own input: an interpreter on a code file, a check-named script, a request to a local service. */
function isRunStep(step: string): boolean {
	const text = peelWrappers(step);
	if (NOT_A_RUN.test(text)) return false;
	if (/^(?:curl|wget|http|xh)\s/.test(text)) return LOCAL_SERVICE.test(text);
	if (ONE_LINER.test(text)) return /import |require\(|from /.test(text);
	const [first = ""] = text.split(/\s+/);
	if (CHECK_NAMED_PATH.test(first)) return true;
	if (!INTERPRETER.test(`${text} `)) return false;
	const file = text.split(/\s+/).slice(1).find(token => !token.startsWith("-"))?.replace(/^["']|["']$/g, "") ?? "";
	return new RegExp(`\\.(?:${EXT_PATTERN})$`, "i").test(file);
}

/** A shell command clears the gate when one of its segments is a check or a run of the program. */
export function isCheckCommand(command: string): boolean {
	return commandSegments(String(command ?? "")).segments.some(segment => isCheckToolStep(segment) || isRunStep(segment));
}

/** Output that says a check failed although the command exited 0 (its exit status was a later command's). */
export const FAIL_MARK = /(^|\s)[1-9]\d* (failed|failing|errors?)\b|^not ok \d|Traceback \(most recent call last\)|error TS\d{3,5}|^FAIL\s|npm ERR!|^FAILED |\bFAILED \(|panicked at|^E\s{3}\S/m;

export interface CheckResult {
	/** The tool reported an error, or the exit code is not 0. */
	failed?: boolean;
	/** Text the command printed. */
	output?: string;
	/** Started in the background; its outcome arrives later. */
	background?: boolean;
	/** The background task's id, so its end can be matched to this start. */
	taskId?: string;
}

export type CheckOutcome = { kind: "pass" } | { kind: "background" } | { kind: "unknown" } | { kind: "fail"; snippet: string };
type Settled = Exclude<CheckOutcome, { kind: "background" } | { kind: "unknown" }>;

const MAX_FAILURES = 8;
const clip = (text: string, max: number) => text.length > max ? `${text.slice(0, max - 1)}…` : text;

/** What a check command's result means for the gate; undefined when the command is not a check. */
export function checkOutcome(command: string, result: CheckResult): CheckOutcome | undefined {
	if (!isCheckCommand(command)) return undefined;
	if (result.background) return { kind: "background" };
	const output = result.output ?? "";
	const marked = FAIL_MARK.exec(output);
	const exitLines = [...output.matchAll(/^[ \t]*(?:EXIT_CODE\s*=|exit code\s*:)\s*(\d+)[ \t]*$/gim)];
	const badExit = exitLines.find(match => Number(match[1]) !== 0);
	if (result.failed === undefined && !output.trim()) return { kind: "unknown" };
	if (!result.failed && !badExit && !(marked && commandSegments(command).exitMasked)) return { kind: "pass" };
	const lines = output.split("\n");
	const line = badExit?.[0] ?? (marked ? lines.find(candidate => FAIL_MARK.test(candidate)) ?? "" : lines.map(row => row.trim()).filter(Boolean).at(-1) ?? "Check result was empty or lost");
	return { kind: "fail", snippet: clip(line.trim(), 100) };
}

/** The text with everything inside quotes (and each backslash escape) blanked to `_`, same length: a `>` in a message is not a redirection. */
function blankQuoted(text: string): string {
	let quote = "", blank = "";
	for (let at = 0; at < text.length; at++) {
		const char = text[at];
		if (char === "\\" && quote !== "'") { const escape = text.slice(at, at + 2); blank += "_".repeat(escape.length); at += escape.length - 1; continue; }
		if (quote) { if (char === quote) { quote = ""; blank += char; } else blank += "_"; continue; }
		if (char === '"' || char === "'") quote = char;
		blank += char;
	}
	return blank;
}

/** Files a shell command writes: `sed -i`, redirection, `tee`. */
export function shellWrittenFiles(command: string): string[] {
	const files = new Set<string>();
	for (const segment of commandSegments(command).segments) {
		const text = peelWrappers(segment);
		const tokens = text.split(/\s+/).map(token => token.replace(/^["']|["']$/g, ""));
		if (/^sed\s(?:\S+\s)*?-[A-Za-z]*i/.test(text)) for (const token of tokens.slice(1)) if (/\.\w+$/.test(token) && !token.startsWith("-")) files.add(token);
		if (/^tee\s/.test(text)) for (const token of tokens.slice(1)) { if (/^\d*[<>]/.test(token)) break; if (!token.startsWith("-")) files.add(token); }
		// Found on the blanked copy, read from the real text: a quoted target after an unquoted `>` still counts.
		for (const match of blankQuoted(segment).matchAll(/(?<![0-9&<>])>>?\s*(?!&)(?:"([^"]+)"|'([^']+)'|([^\s;&|<>()]+))/dg)) {
			const [from, to] = match.indices!.slice(1).find(Boolean) ?? [0, 0];
			const target = segment.slice(from, to);
			if (target && !target.startsWith("/dev/")) files.add(target);
		}
	}
	return [...files];
}

/** A command that publishes work to others: a push, a package publish, a release. */
export function isPublishCommand(command: string): boolean {
	return commandSegments(String(command ?? "")).segments.some(segment => {
		const text = peelWrappers(segment);
		if (/(?:^|\s)(?:--dry-run|-h|--help)(?:\s|$)/.test(text)) return false;
		return /^git\s+(?:-\S+\s+(?:\S+\s+)?)*?push\b/.test(text)
			|| /^(?:npm|pnpm|yarn|bun)\s+publish\b/.test(text) || /^cargo\s+publish\b/.test(text) || /^twine\s+upload\b/.test(text) || /^gh\s+release\s+create\b/.test(text);
	});
}

// ---------- what a check covers ----------

/** Tools that build or test the whole project, whatever paths or flags follow. */
const WHOLE_PROJECT = /^(?:\.\/)?(?:cargo|make|gradlew?|mvn|dotnet|cmake|ctest|ninja|docker|tox|nox)\b/;
/** A type check by project file or build mode covers the project, not the files in the command. */
const TSC_PROJECT = /\b(?:vue-)?tsc\b.*(?:^|\s)(?:-p|--project|-b|--build)(?:\s|=|$)/;
/** Flags whose next word is a value (a config, an output folder, a name pattern), never a file to check. */
const VALUE_FLAG = /^(?:-[pCrfkto]|--(?:project|config|tsconfig|outDir|out|outfile|output|rootDir|rootdir|cwd|root|reporter|test-reporter|manifest-path|import|require|loader|experimental-loader|env-file|ignore|exclude|ext|format|filter|grep|cov|junitxml|testNamePattern|test-name-pattern))$/;
/** Words a command is made of that can also be a folder name: they never name what to check. */
const COMMAND_WORD = /^(?:test|check|build|run|lint|vet|verify|ci|all|compile|exec|install|clippy|typecheck|e2e|smoke)$/;
const TEST_FILE = /(?:^|[/._-])(?:tests?|specs?|__tests__)(?:[/._-]|$)/i;
const TEST_COMMAND = /(?:^|\s)(?:--test|test|nextest)(?:\s|$)|\b(?:pytest|unittest|vitest|jest|mocha|ava|tap|playwright|phpunit|rspec)\b/;
const IMPORT_LINE = /\b(?:import|require|from|include|use|load|source)\b/;
/** Names too common to tie a source file to a test: the folder beside them is needed too. */
const GENERIC_STEM = /^(?:index|main|mod|init|__init__|app|utils?|types?|config|lib|common|base|helpers?)$/;
const TEST_READ_BYTES = 64 * 1024;

const wordsOf = (text: string) => (text.match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map(word => word.replace(/^["']|["']$/g, ""));
const nameTokens = (text: string) => text.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
const hasRun = (hay: readonly string[], needle: readonly string[]) => needle.length > 0 && hay.some((_, at) => needle.every((token, offset) => hay[at + offset] === token));
const under = (file: string, path: string) => file === path || file.startsWith(`${path}/`);

/** A word of a command as a project path ("." is the project root): `./`, `a/../b`, a trailing slash, `::case` and Go's `/...` are folded away. */
function namedPath(word: string, base: string, root?: string): string {
	let path = word.replace(/::.*$/, "").replaceAll("\\", "/").replace(/\/?\.\.\.$/, "") || ".";
	if (!path.startsWith("/")) path = base ? `${base}/${path}` : path;
	else if (root && (path === root || path.startsWith(`${root}/`))) path = path.slice(root.length + 1) || ".";
	return posix.normalize(path).replace(/^(?:\.\/)+/, "").replace(/(?<=.)\/+$/, "") || ".";
}

/** Paths a check step names: code files and folders. Flag values, config files and plain words are not; a bare word is a folder only when a changed file lives under it. */
function namedPaths(step: string, base: string, root: string | undefined, changed: readonly string[]): string[] {
	const found: string[] = [];
	const parts = wordsOf(step);
	for (let at = 1; at < parts.length; at++) {
		const word = parts[at];
		if (word.startsWith("-")) { if (VALUE_FLAG.test(word)) at++; continue; }
		const path = namedPath(word, base, root);
		const pathLike = !word.startsWith("@") && (CODE_EXT.has(extensionOf(word.replace(/::.*$/, ""))) || /^\.{1,3}$|[\\/]\.\.\.$/.test(word) || /[\\/]/.test(word) && !/\.\w+$/.test(word));
		if (pathLike || !COMMAND_WORD.test(word) && changed.some(file => file.startsWith(`${path}/`))) found.push(path);
	}
	return found;
}

/** The first bytes of a regular file; a pipe, device or folder (opening a FIFO would block) reads as empty. */
function readHead(file: string, root?: string): string {
	let fd: number | undefined;
	try {
		const path = resolve(root ?? process.cwd(), file);
		if (!statSync(path).isFile()) return "";
		fd = openSync(path, "r");
		const buffer = Buffer.alloc(TEST_READ_BYTES);
		return buffer.toString("utf8", 0, readSync(fd, buffer, 0, TEST_READ_BYTES, 0));
	} catch { return ""; } finally { if (fd !== undefined) closeSync(fd); }
}

/** A test file is about a source file when its name carries the source's name, or one of its import lines does. */
function testsFile(test: string, file: string, root?: string): boolean {
	const parts = file.split("/");
	const stem = (parts.at(-1) ?? "").replace(/\.[^.]+$/, "");
	const needle = nameTokens(GENERIC_STEM.test(stem) && parts.length > 1 ? `${parts.at(-2)}/${stem}` : stem);
	if (hasRun(nameTokens(test.split("/").at(-1) ?? ""), needle)) return true;
	return readHead(test, root).split("\n").some(line => IMPORT_LINE.test(line) && hasRun(nameTokens(line), needle));
}

/** What one chain of commands that all ran (joined by `&&`, `;` or a pipe) covers. `base` is the folder a `cd` moved to. */
function chainCovered(segments: readonly string[], changed: readonly string[], root: string | undefined, folder: { base: string }): Set<string> | undefined {
	const covered = new Set<string>();
	const tests: string[] = [];
	for (const segment of segments) {
		const step = peelWrappers(segment);
		const cd = /^cd\s+(\S+)$/.exec(step);
		if (cd) { folder.base = namedPath(cd[1].replace(/^["']|["']$/g, ""), folder.base, root); if (folder.base === ".") folder.base = ""; continue; }
		const tool = isCheckToolStep(step), run = !tool && isRunStep(step);
		if (!tool && !run) continue;
		const whole = WHOLE_PROJECT.test(step) || tool && TSC_PROJECT.test(step) || run && (/^(?:curl|wget|http|xh)\s/.test(step) || ONE_LINER.test(step) || CHECK_NAMED_PATH.test(step.split(/\s+/)[0]));
		const paths = whole ? [] : namedPaths(step, folder.base, root, changed);
		if (!paths.length || paths.includes(".")) {
			// The whole project, or after a `cd` only the folder it moved to.
			if (!folder.base) return undefined;
			for (const file of changed) if (under(file, folder.base)) covered.add(file);
			continue;
		}
		const testRun = run || TEST_COMMAND.test(step);
		for (const path of paths) {
			for (const file of changed) if (under(file, path)) { covered.add(file); if (testRun && TEST_FILE.test(file)) tests.push(file); }
			if (testRun && TEST_FILE.test(path) && CODE_EXT.has(extensionOf(path))) tests.push(path);
		}
	}
	for (const file of changed) if (!covered.has(file) && tests.some(test => testsFile(test, file, root))) covered.add(file);
	return covered;
}

/**
 * The changed files a passing check command proves, or undefined when it proves the whole project.
 * A command that names files or folders covers those; a test run on a test file also covers the changed
 * sources that test is about. Whole-project tools, bare runs and project scripts cover everything, or after a
 * `cd` everything under that folder. Alternatives joined by `||` cover only what every alternative covers.
 */
export function filesCovered(command: string, changed: readonly string[], root?: string): Set<string> | undefined {
	const { segments, joins } = commandSegments(command);
	const chains: string[][] = [[]];
	segments.forEach((segment, at) => { chains.at(-1)!.push(segment); if (joins[at] === "||") chains.push([]); });
	const folder = { base: "" };
	let covered: Set<string> | undefined;
	chains.forEach((chain, at) => {
		const next = chainCovered(chain, changed, root, folder);
		if (at === 0 || covered === undefined) covered = next;
		else if (next) covered = new Set([...covered].filter(file => next.has(file)));
	});
	return covered;
}

// ---------- texts ----------

export function fileList(files: readonly string[]): string {
	const shown = files.slice(0, 4).map(file => file.length > 60 ? `…${file.slice(-59)}` : file);
	return files.length > 4 ? `${shown.join(", ")} and ${files.length - 4} more` : shown.join(", ");
}

/** A final report that puts part of the request off to a later round. The word alone also describes a subject ("loaded deferred", "deferred payments"): only a promise to do it later, or a heading, counts. */
export const DEFER = /follows? (?:as|in) (?:its own|a) (?:small |separate )?(?:update|step|round|change)|in a (?:later|follow-up|separate|next) (?:step|round|pass|update|change)|left (?:it |this |that )?for (?:later|a follow-up|the next)|(?:will|can) (?:do|add|handle|finish) (?:it|that|this|the rest) (?:later|next time|in a follow-up)|\b(?:I|we)(?: have|['\u2019]ve)? (?:deferred|postponed)\b|\b(?:deferred|postponed) (?:to|until|for) (?:a |the )?(?:later|next|follow-up|future|another)|(?<=^[ \t#>*-]*)(?:deferred|postponed)\*{0,2}[ \t]*:/im;
export const deferredPhrase = (report: string): string | undefined => DEFER.exec(report)?.[0];
/** The report names the failed command or says something failed, and claims no success next to it. */
// Quoting the command is not stating its result: only a failure word counts.
const statesFailure = (report: string): boolean =>
	/\bfail(?:s|ed|ing|ure)?\b|\b(?:is|still|are) (?:red|broken)\b/i.test(report) && !/\b(?:all )?(?:tests? )?pass(?:es|ed|ing)?\b|\bgreen\b|\bsucceed(?:s|ed)?\b/i.test(report);

export const checkTexts = {
	stopUnchecked: (files: readonly string[]) => `Code changed after its last check: ${fileList(files)}. Run the check that proves this change (the tests it can break, the build or type check, or the program on real input) and read the result before you report. If nothing here can run it, say so in the report and why.`,
	stopFailed: (failed: { command: string; snippet: string }) => `The last check failed: \`${failed.command}\`${failed.snippet ? ` — ${failed.snippet}` : ""}. Fix the cause and run it again, or put the failure in the report next to what works.`,
	shipUnchecked: (files: readonly string[]) => `Hold the push: code changed after its last check (${fileList(files)}). Run the check that proves it first, then push.`,
	shipFailed: (failed: { command: string }) => `Hold the push: the last check failed (\`${failed.command}\`). Fix it or say in the report why it ships anyway, then push.`,
	copies: "Before you report, list every copy the change must reach (the deploy, a mirror or replica, a packaged zip or fix script, a cache purge, the GitHub push, other sites that carry it) and bring each up to date, or say which one is left and why.",
	deferred: (phrase: string) => `Your report puts off «${phrase}». Do it now, or list it as not done with the reason.`,
	look: (files: readonly string[]) => `Changed and not looked at: ${fileList(files)}. Open the real output (a page at phone width 360 px and at desktop width; a document or slide rendered) and look at the images before you report or push. A text check (curl, grep, a passing test) shows that words are there, not that they can be read.`,
};

// ---------- what the user forbade ----------

export interface RunBans { check: boolean; look: boolean }

const NEGATE = String.raw`(?:do not|don'?t|never|no need to|need not|not to|avoid)`;
const DETERMINER = String.raw`(?:(?:the|my|any|all|your|a|some)\s+)*(?:(?:unit|integration|e2e|existing|new)\s+)?`;
const CHECK_WORDS = String.raw`(?:tests?|test suites?|specs?|builds?|checks?|linters?|lint|type ?checks?|compil\w+|commands?|scripts?|code|anything|it|them)`;
const UI_WORDS = String.raw`(?:browsers?|screenshots?|previews?|renders?|rendering|pages?|dev servers?|visual\w*)`;
const CLAUSE_END = String.raw`(?=\s*(?:please\b|needed\b|required\b|necessary\b|[.,;!:\n]|$))`;
const EN_BANS_CHECK: RegExp[] = [
	new RegExp(String.raw`\b${NEGATE}\s+(?:(?:actually|even|really)\s+)?(?:run|execute|launch|start)\s+${DETERMINER}${CHECK_WORDS}\b`, "gi"),
	new RegExp(String.raw`\b(?:do not|don'?t|never)\s+(?:test|build|compile|verify|lint)\b`, "gi"),
	new RegExp(String.raw`\b(?:skip|omit)\s+(?:running\s+)?${DETERMINER}(?:tests?|builds?|checks?|verification)\b`, "gi"),
	new RegExp(String.raw`\bwithout\s+(?:running|executing|testing|building)\b`, "gi"),
	new RegExp(String.raw`\bno\s+(?:(?:test|build|check)\s+runs?|(?:unit |integration )?tests?|builds?|checks?|verification)${CLAUSE_END}`, "gi"),
];
const EN_BANS_LOOK: RegExp[] = [
	new RegExp(String.raw`\b${NEGATE}\s+(?:open|launch|start|use|take|show|render|look at|check)\s+${DETERMINER}${UI_WORDS}\b`, "gi"),
	new RegExp(String.raw`\bwithout\s+(?:opening|launching|taking|rendering|a browser|screenshots?)\b`, "gi"),
	new RegExp(String.raw`\bno\s+${UI_WORDS}${CLAUSE_END}`, "gi"),
];
const EN_BANS_ALL = /\b(?:do not|don'?t|never)\s+(?:run|execute)\s+anything\b|\bnothing\s+(?:should|must|needs? to)\s+be\s+(?:run|executed)\b/gi;
// Turkish is read on text folded to ASCII (ç ı ş ğ ö ü), so a message typed without diacritics counts too.
const TR_END = String.raw`(?=\s*(?:[.,;!:\n]|$|lutfen\b|ama\b|sadece\b|yalnizca\b))`;
const TR_BANS_CHECK: RegExp[] = [
	/calistir(?:mayin|mayiniz|mayalim|madan)(?![a-z])/g,
	new RegExp(String.raw`calistirma${TR_END}`, "g"),
	/\btest\s+(?:etme|yapma)(?:yin|yiniz)?(?![a-z])/g,
	/\b(?:build|derleme)\s+(?:yapma|alma|etme)(?:yin|yiniz)?(?![a-z])/g,
	/\b(?:test|build|derleme)\w*\s+(?:gerek yok|gerekmez)/g,
];
const TR_BANS_LOOK: RegExp[] = [
	/\b(?:tarayici|browser|ekran goruntusu|screenshot|onizleme)\w*\s+(?:acma|alma|kullanma)(?:yin|yiniz)?(?![a-z])/g,
	/\bgorsel\s+(?:kontrol|dogrulama)\s+(?:yapma|gerek yok|gerekmez)/g,
];
const TR_BANS_ALL = /\bhicbir\s+(?:sey\w*|komut\w*)\s+calistirma/g;
/** Words after a ban that narrow it to a place or a case: the instruction then stays the model's to apply, not a switch-off. */
const SCOPED = /^\s+(?:for|in|on|under|inside|against|of|that|which)\b/i;

const foldTurkish = (text: string) => text.toLocaleLowerCase("tr-TR").replace(/ç/g, "c").replace(/ı/g, "i").replace(/ş/g, "s").replace(/ğ/g, "g").replace(/ö/g, "o").replace(/ü/g, "u");
const banned = (patterns: readonly RegExp[], text: string, scoped: boolean) => patterns.some(pattern => [...text.matchAll(pattern)].some(match => !scoped || !SCOPED.test(text.slice(match.index! + match[0].length))));

/** What the user's own message forbids running: tests and builds, or opening a browser or screenshots. Plain mentions ("run the tests and tell me") forbid nothing. */
export function runsForbiddenBy(message: string): RunBans {
	const prose = String(message ?? "").replace(/```[\s\S]*?```|`[^`\n]*`/g, " ").split("\n").filter(line => !/^\s*>/.test(line)).join("\n").replace(/[\u2018\u2019]/g, "'")
		.replace(/\b(?:do not|don'?t|never)\s+(?:skip|omit)\s+(?:the\s+|any\s+|unit\s+)*(?:tests?|builds?|checks?)\b/gi, "");
	const folded = foldTurkish(prose);
	const all = banned([EN_BANS_ALL], prose, false) || banned([TR_BANS_ALL], folded, false);
	return {
		check: all || banned(EN_BANS_CHECK, prose, true) || banned(TR_BANS_CHECK, folded, false),
		look: all || banned(EN_BANS_LOOK, prose, true) || banned(TR_BANS_LOOK, folded, false),
	};
}

// ---------- ledger ----------

export interface LedgerSwitches { check: boolean; look: boolean }

/**
 * What changed and was not checked or looked at, plus the once-per-prompt asks.
 * Unchecked and unlooked entries persist across prompts; the asks reset with each user prompt.
 */
export function createCheckLedger() {
	/** Unchecked code files, each with the revision of its last change. */
	const unchecked = new Map<string, number>();
	const unlooked = new Set<string>();
	/** Checks started in the background, by task id: what they run and how many changes existed when they started. */
	const background = new Map<string, { command: string; revision: number; settledAt?: number }>();
	/** Checks that failed and have not been answered by a pass, oldest first (bounded); `files` are the changed files each covered, undefined when it covered the whole project. */
	let failures: { command: string; snippet: string; files?: Set<string> }[] = [];
	let revision = 0, visibleChangedAt = 0, settlement = 0;
	/** The project folder the agent last changed files in: what a command's absolute and relative paths are read against. */
	let root: string | undefined;
	let codeThisPrompt = false, visibleThisPrompt = false, anyThisPrompt = false, asked = false, held = false;
	/** What the user's message for this prompt forbade running. */
	let bans: RunBans = { check: false, look: false };
	/** Assistant messages seen, and the one after which the gate asked about unchecked code: the same settle, whichever owner runs first. */
	let turn = 0, askedCheckTurn = -1;
	const checkPending = () => unchecked.size > 0 || failures.length > 0;
	/** The most recent failure still outstanding. */
	const failure = () => { const last = failures.at(-1); return last && { command: clip(last.command, 80), snippet: last.snippet }; };
	const uncheckedFiles = () => [...unchecked.keys()];
	/** The check part of the end-of-turn ask; a report that already says what failed did what the ask would ask for. */
	const checkAsk = (report: string): string | undefined => {
		if (!codeThisPrompt || !checkPending()) return undefined;
		if (unchecked.size) return checkTexts.stopUnchecked(uncheckedFiles());
		return statesFailure(report) ? undefined : checkTexts.stopFailed(failure()!);
	};
	/** A finished check proves the changes made up to `upTo` that it covers, not those made while it ran or files it never named. */
	const settle = (command: string, outcome: Settled, upTo: number) => {
		settlement++;
		const proven = new Set([...unchecked].filter(([, changed]) => changed <= upTo).map(([file]) => file));
		// A file edited again after this check started is not proven by it, nor is its earlier failure answered.
		const newer = new Set([...unchecked].filter(([, changed]) => changed > upTo).map(([file]) => file));
		const universe = [...new Set([...proven, ...failures.flatMap(failure => [...failure.files ?? []])])].filter(file => !newer.has(file));
		const covered = filesCovered(command, universe, root);
		for (const file of covered ?? proven) if (proven.has(file)) unchecked.delete(file);
		if (outcome.kind !== "pass") {
			failures = failures.filter(failure => failure.command !== command);
			failures.push({ command, snippet: outcome.snippet, files: covered && new Set(covered) });
			if (failures.length > MAX_FAILURES) failures.shift();
			return;
		}
		// A pass of the whole project, or of the same command, ends a failure; a narrower pass ends it only once every file it covered has passed.
		failures = failures.filter(failure => {
			if (!covered || command === failure.command) return false;
			if (!failure.files?.size) return true;
			for (const file of covered) failure.files.delete(file);
			return failure.files.size > 0;
		});
	};
	return {
		/** A file the agent wrote or edited. */
		change(file: string, cwd?: string) {
			anyThisPrompt = true;
			revision++;
			if (cwd) root = cwd.replaceAll("\\", "/").replace(/\/+$/, "");
			if (isCodeFile(file, cwd)) { unchecked.set(projectPath(file, cwd), revision); codeThisPrompt = true; }
			if (isVisibleFile(file, cwd)) { unlooked.add(projectPath(file, cwd)); visibleThisPrompt = true; visibleChangedAt = Date.now(); }
		},
		/** A command that ran. Returns what it meant for the gate; undefined when it was not a check. A check started in the background proves nothing until `backgroundEnded`. */
		check(command: string, result: CheckResult): CheckOutcome | undefined {
			const outcome = checkOutcome(command, result);
			if (!outcome) return undefined;
			if (outcome.kind === "background") {
				if (result.taskId) {
					background.set(result.taskId, { command, revision });
					while (background.size > 32) background.delete(background.keys().next().value!);
				}
				return outcome;
			}
			if (outcome.kind !== "unknown") settle(command, outcome, revision);
			return outcome;
		},
		/** A background task ended with this exit and output. Does nothing for a task that was not a check started here. */
		backgroundEnded(taskId: string, result: Omit<CheckResult, "background" | "taskId">): CheckOutcome | undefined {
			const started = background.get(taskId);
			if (!started) return undefined;
			const outcome = checkOutcome(started.command, result);
			if (outcome && outcome.kind !== "background" && outcome.kind !== "unknown" && (started.settledAt === undefined || started.settledAt === settlement && outcome.kind === "fail")) {
				settle(started.command, outcome, started.revision);
				started.settledAt = settlement;
			}
			return outcome;
		},
		/** An image or rendered output was opened. */
		look() { unlooked.clear(); },
		/** When (epoch ms) the latest visible file was written: an image older than that shows an earlier state. */
		visibleChangedAt: () => visibleChangedAt,
		/** `message` is what the user wrote: a ban on running checks or opening a browser holds for this prompt only. */
		/** The user's message for this prompt forbids running checks. */
		checksForbidden() { return bans.check; },
		newPrompt(message = "") { codeThisPrompt = false; visibleThisPrompt = false; anyThisPrompt = false; asked = false; held = false; askedCheckTurn = -1; bans = runsForbiddenBy(message); },
		/** An assistant message ended. */
		turnEnded() { turn++; },
		reset() { this.newPrompt(); unchecked.clear(); unlooked.clear(); background.clear(); failures = []; visibleChangedAt = 0; },
		/** The text for the end of a turn: once per prompt, only for what this prompt changed. `lookOwned` is true when another owner already asks for the look; `report` is the final assistant message. */
		finish(switches: LedgerSwitches, lookOwned = false, report = ""): string | undefined {
			if (asked) return undefined;
			const parts: string[] = [];
			const phrase = switches.check && anyThisPrompt ? deferredPhrase(report) : undefined;
			const check = switches.check && !bans.check ? checkAsk(report) : undefined;
			if (check) { parts.push(check); askedCheckTurn = turn; }
			if (switches.look && !bans.look && !lookOwned && visibleThisPrompt && unlooked.size) parts.push(checkTexts.look([...unlooked]));
			if (phrase) parts.push(checkTexts.deferred(phrase));
			if (!parts.length) return undefined;
			asked = true;
			return [...parts, checkTexts.copies].join("\n\n");
		},
		/** The text that holds a publishing command: once per prompt. */
		beforePublish(switches: LedgerSwitches): string | undefined {
			if (held) return undefined;
			const parts: string[] = [];
			if (switches.check && !bans.check && checkPending()) parts.push(unchecked.size ? checkTexts.shipUnchecked(uncheckedFiles()) : checkTexts.shipFailed(failure()!));
			if (switches.look && !bans.look && unlooked.size) parts.push(checkTexts.look([...unlooked]));
			if (!parts.length) return undefined;
			held = true;
			return parts.join("\n\n");
		},
		/** True when this gate asks about unchecked code at this settle, or asked at it already: other end-of-turn check nudges stay silent. When the gate stays silent (the run did not end with a stop, the user forbade running checks, it asked after an earlier turn) they speak as before. */
		coversCheck: (switches: LedgerSwitches, last: { stop?: string; report: string }): boolean => {
			if (!switches.check || bans.check) return false;
			if (askedCheckTurn >= 0) return askedCheckTurn === turn;
			return last.stop === "stop" && checkAsk(last.report) !== undefined;
		},
		snapshot: () => ({ unchecked: uncheckedFiles(), unlooked: [...unlooked], failed: failure(), codeThisPrompt, visibleThisPrompt }),
	};
}

export type CheckLedger = ReturnType<typeof createCheckLedger>;

/** The last assistant turn, kept beside the ledger so every end-of-turn owner reads the same one. */
export const finalTurn: { stop?: string; report: string } = ((globalThis as any)[Symbol.for("yunus-pi.final-turn.v1")] ??= { report: "" });

/** Commands a gate has held: a retry of the same command passes every gate, so one command is held once, whoever held it. */
const HELD = ((globalThis as any)[Symbol.for("yunus-pi.held-commands.v1")] ??= new Map<string, string>()) as Map<string, string>;
export const wasHeld = (command: string): boolean => HELD.has(command);
/** The receipts gate records its own waiver on a repeat, so it skips only commands the check gate held. */
export const heldByCheckGate = (command: string): boolean => HELD.get(command) === "check-gate";
export const clearHeld = () => HELD.clear();
export function noteHeld(command: string, owner = "check-gate"): void {
	HELD.set(command, owner);
	while (HELD.size > 32) HELD.delete(HELD.keys().next().value!);
}

/** Armed while the check gate is loaded in this process (not in a subagent child), so others know it speaks. */
const ARMED = Symbol.for("yunus-pi.check-gate-armed.v1");
export const armCheckGate = () => { (globalThis as any)[ARMED] = true; };
/** True when the check gate asks about this settle's unchecked code, so the older nudges for the same state hold back. */
/** The user forbade running checks this prompt: no other owner asks for one either. */
export const userForbidsChecks = (): boolean => (globalThis as any)[ARMED] === true && sharedCheckLedger().checksForbidden();
export const checkGateCovers = (): boolean => (globalThis as any)[ARMED] === true && sharedCheckLedger().coversCheck({ check: checkGateOn(), look: lookGateOn() }, finalTurn);

/** One ledger per process: the extension loader evaluates a module once per importer. */
const SHARED = Symbol.for("yunus-pi.check-ledger.v1");
export function sharedCheckLedger(): CheckLedger {
	return ((globalThis as any)[SHARED] ??= createCheckLedger());
}

/** PI_CHECK_GATE=0 turns off the whole gate, the look part too; PI_LOOK_GATE=0 turns off only the look part. */
export const checkGateOn = () => process.env.PI_CHECK_GATE !== "0";
export const lookGateOn = () => checkGateOn() && process.env.PI_LOOK_GATE !== "0";
