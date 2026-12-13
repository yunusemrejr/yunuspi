/**
 * Session facts — one stored, model-only line at each human message: local
 * time, session spend, context occupancy, prompt-cache hits, the last run's
 * time and cost and, for a session that may run on the ChatGPT subscription,
 * the week's quota used and what this session added (read from the shared
 * reading in lib/codex-usage.ts; the network is asked about it at session
 * start and, in the background, at each human message). A message that
 * asks for speed adds the haste sentence to that same line, once; a request that
 * names a subject adds the installed guides that match it (at most three).
 *
 * The line is returned once from before_agent_start and stored in the session,
 * so later requests replay the same bytes. Regenerating it per request would
 * change the prompt prefix every step and re-bill the whole transcript; a
 * figure that is not known is left out of the line, never invented.
 *
 * A run is everything the session does after one message from the user. The
 * extension owns the run's checkpoints (`run.softMinutes`, `run.softUsd`, both
 * from lib/team.ts): at each, and when the run spirals (errors in a row, the
 * same call failing, money spent with no verified progress), the decision
 * model gives a course check (lib/course-check.ts). On track says one line to
 * the user and nothing to the model; off track or looping sends one steer, a
 * message of its own, shown in the transcript: text appended to a tool result
 * reads as part of a file, and a model rightly distrusts instructions it finds
 * there. Nothing is stopped or refused, and no time or money limit is ever
 * put to the model as a reason to wrap up. While a goal is active the goal
 * owns checkpoints, ceiling and pause (goal.ts). The live run is shared with
 * cost-governor's /budget through Symbol.for("yunus-pi.run.v1").
 *
 * Child processes (PI_SUBAGENT_CHILD=1) register nothing.
 */
import type { ExtensionAPI } from "@yunuspi/coding-agent";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { collectSessionMetrics } from "@yunuspi/coding-agent/session-accounting";
import { createSpendMeter } from "./lib/session-spend.ts";
import { machineLine, probeMachine } from "./lib/machine-facts.ts";
import {
	advanceCheckpoint, checkpointDue, checkpointNotice, courseJudge, CourseWatch, firstCheckpoint, loopingNotice, loopingSteer, offTrackNotice, offTrackSteer, runCourseCheck, type Checkpoint,
} from "./lib/course-check.ts";
import { DEFAULT_TEAM_CONFIG, loadTeamConfig, type RunBudget, type TeamSettings } from "./lib/team.ts";
import { codexQuotaText, readCodexUsageFor, sessionIdOf, usesCodex } from "./lib/codex-usage.ts";
import { resolveTimeZone } from "./lib/session-signals.ts";
import { goalUserWords } from "./lib/goal-state.ts";
import { goalAssignment } from "./lib/presets.ts";
import { skillsReminder } from "./lib/yunskills-active.ts";
import { catalogSkills, matchingGuides, type CatalogSkill } from "./lib/skill-review.ts";
import { askJev } from "./lib/jev-client.ts";
import { askTypedDecision, BOLD_EXAMPLE_SCALES, EXAMPLE_SCALE_DESCRIPTIONS, MAX_BOLD_PICKS, type ExampleScale } from "./lib/micro-intelligence/jev-decisions.ts";
import type { JudgeFn } from "./lib/micro-intelligence/review.ts";
import { goalRequestText } from "./lib/media-work.ts";
import { uiPromptCue } from "./lib/ui-doctrine.ts";
import { Pace, type PaceSubagent } from "./lib/pace.ts";
import { AGENT_ROOT } from "./lib/self-mutation-guard.ts";
import { liveSigns, remoteLabel, cacheLayers, repoRoot } from "./lib/bearings.ts";
import { loadSlowStore, recordDuration, saveSlowStore, slowLine, slowResultNote, slowStoreFile, SLOW_MS } from "./lib/slow-commands.ts";
import { getAgentDir } from "@yunuspi/coding-agent";

const RUN_STATE = Symbol.for("yunus-pi.run.v1");
/** Set by goal.ts: true while a goal is active and owns the checkpoints. */
const GOAL_ACTIVE = Symbol.for("yunus-pi.goal-active.v1");
/** The pace note goes to the model only, like the facts line. */
const PACE_NOTE_TYPE = "pace-note";
/** The window is measured per extension runtime, which serves one session at a time. */
const PACE_SESSION = "session";
/** Subagent spans kept for the average; older ones cannot overlap a live window. */
const MAX_SUBAGENT_SPANS = 128;

/** A subagent span with the id that closes it. */
interface SubagentSpan extends PaceSubagent {
	key: string;
}
const CUSTOM_TYPE = "session-facts";
const COURSE_NOTE_TYPE = "course-check";
const HURRY_NOTE_TYPE = "session-hurry";
const STEER_NOTE_TYPE = "session-steer-guides";
/** Events further apart than this are idle time, not run time. */
const GAP_MS = 10 * 60_000;
/** All local commands behind the Where line share this budget. */
const WHERE_LIMIT_MS = 1_000;
const WHERE_MAX_CHARS = 320;

function gitText(cwd: string, args: string[], left: () => number): string | undefined {
	const timeout = left();
	if (timeout <= 0) return undefined;
	try {
		return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout }).trim();
	} catch {
		return undefined;
	}
}

/** Repositories one or two levels below a folder, bounded and sorted; dot folders (tool caches, `.nvm`) are not projects. */
function repositoriesBelow(cwd: string): string[] {
	const found: string[] = [];
	const visit = (dir: string, depth: number): void => {
		if (depth > 2 || found.length >= 50) return;
		let entries;
		try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
		for (const entry of entries) {
			if (!entry.isDirectory() || entry.name === "node_modules" || entry.name.startsWith(".")) continue;
			const child = join(dir, entry.name);
			if (existsSync(join(child, ".git"))) found.push(entry.name);
			else if (depth < 2) visit(child, depth + 1);
		}
	};
	visit(cwd, 1);
	return found.sort();
}

/** One line saying which folder this session is in and what it is, from the machine. */
export function whereLine(cwd: string, home = homedir()): string {
	const folder = resolve(String(cwd || "."));
	const resolvedHome = resolve(home);
	const start = Date.now();
	const left = (): number => Math.max(0, WHERE_LIMIT_MS - (Date.now() - start));
	const relativeFolder = relative(resolvedHome, folder);
	const shortFolder = relativeFolder === "" ? "~"
		: relativeFolder === ".." || relativeFolder.startsWith(`..${sep}`) || isAbsolute(relativeFolder) ? folder
		: `~/${relativeFolder.split(sep).join("/")}`;
	let kind: string;
	let signs: string[] = [];
	let layers: string[] = [];
	// Three git processes in all: this runs before every prompt, and each one costs more than its answer.
	const [top, prefix = ""] = gitText(folder, ["rev-parse", "--show-toplevel", "--show-prefix"], left)?.split("\n") ?? [];
	if (top) {
		const root = resolve(top);
		// A git answer that is missing (budget spent, git failed) stays out of the line instead of reading as "none", "detached" or 0.
		const remoteLines = gitText(root, ["remote", "-v"], left)?.split("\n").filter(Boolean);
		const urls = new Map<string, string>();
		for (const entry of remoteLines ?? []) {
			const [name, rest] = entry.split("\t");
			if (!urls.has(name)) urls.set(name, rest?.replace(/ \((?:fetch|push)\)(?: \[[^\]]*\])?$/, "") ?? "");
		}
		const remotes = [...urls.keys()];
		const remoteName = urls.has("origin") ? "origin" : remotes[0];
		const remote = remoteLines === undefined ? undefined : remoteName ? remoteLabel(urls.get(remoteName)) : "none";
		// At the root one status call names the branch and counts the changes.
		const status = prefix ? undefined : gitText(root, ["status", "--porcelain=v2", "--branch"], left)?.split("\n").filter(Boolean);
		const head = status?.find((entry) => entry.startsWith("# branch.head "))?.slice("# branch.head ".length);
		const current = head === undefined ? gitText(root, ["branch", "--show-current"], left) : head === "(detached)" ? "" : head;
		const facts: string[] = [];
		if (remote) facts.push(`remote ${remote}`);
		if (current !== undefined) facts.push(`branch ${current || "detached"}`);
		if (status) facts.push(`${status.filter((entry) => !entry.startsWith("#")).length} uncommitted files`);
		// `# branch.ab +2 -0` of the status already read: commits the upstream does not have, at no extra git call.
		const unpushed = Number(/^# branch\.ab \+(\d+) /.exec(status?.find((entry) => entry.startsWith("# branch.ab ")) ?? "")?.[1] ?? 0);
		if (unpushed > 0) facts.push(`${unpushed} unpushed commit${unpushed === 1 ? "" : "s"}`);
		kind = `${prefix ? "a subfolder of the git repository" : "the git repository"} ${basename(root)}${facts.length ? ` (${facts.join(", ")})` : ""}`;
		signs = liveSigns(root, remotes);
		if (signs.length) layers = cacheLayers(root);
	} else {
		if (folder === resolvedHome) {
			kind = "the home folder, no project: a general or system task unless the message names a project";
		} else {
			const repos = repositoriesBelow(folder);
			kind = repos.length ? `a folder holding ${repos.length} repositories (${repos.slice(0, 4).join(", ")})` : "a plain folder with no repository";
		}
	}
	let shown = shortFolder;
	const build = () => {
		const names = layers.length < 2 ? layers[0] : `${layers.slice(0, -1).join(", ")} and ${layers.at(-1)}`;
		const suffix = layers.length ? `; behind ${names}, so a deployed change can stay hidden until that cache is cleared.` : '.';
		return `Where: ${shown} is ${kind}.` + (signs.length ? ` Live system in reach: ${signs.slice(0, 3).join(", ")}; a push or deploy from here changes it${suffix}` : '');
	};
	// A deep folder must not cost the warnings: the session knows its folder, so the middle of the path goes first.
	if (build().length > WHERE_MAX_CHARS) {
		const tail = `…/${shortFolder.split(/[\\/]/).slice(-2).join("/")}`;
		if (tail.length < shown.length) shown = tail;
	}
	while (layers.length && build().length > WHERE_MAX_CHARS) layers.pop();
	const line = build();
	return line.length <= WHERE_MAX_CHARS ? line : `${line.slice(0, WHERE_MAX_CHARS - 1)}…`;
}

/** A message asking for speed, in English or Turkish. */
const HURRY_PATTERNS: RegExp[] = [
	// "rush" and "no time" alone also name features ("rush order", "no time zone").
	/\b(?:in a rush|please rush|rush (?:it|this|through))\b/,
	/\bhurry\b/,
	/\bbe quick(?:er)?\b/,
	// Pace of the agent only: "make the engine faster" or "users find it quickly" describe the product.
	// Said to the agent: at the start of a sentence or after "please", "you", "just" ("make the engine work faster" is a product goal).
	/(?:^|[.!?]\s+|\b(?:please|you|just)\s+)(?:work|go|move|finish|be|do (?:it|this|that)) (?:faster|quicker|quickly)\b/m,
	/\b(?:quickly|faster|quicker),? please\b/,
	/\bas (?:fast|quickly) as (?:you can|possible)\b/,
	/\basap\b/,
	/\btaking (?:too|so) long\b/,
	/\bwe don'?t have all day\b/,
	/\b(?:have|got|there is|there'?s) no time(?!\s+zones?\b)|\bno time to lose\b/,
	/\bacele\b/,
	/çabuk/,
	/\bhızlı ol\b/,
	/(?<!hemen\s)\bhemen\b(?!\s+hemen\b)/, // "hemen hemen" means almost
	/\buzun sürdü/,
	/\bvakit yok\b/,
];

/**
 * True when the message asks for speed. Code is not prose, and a technical
 * term that merely contains one of the words ("faster-whisper") is not a
 * request to hurry.
 */
export function hurryRequested(text: unknown): boolean {
	if (typeof text !== "string" || !text) return false;
	const prose = text
		.replace(/```[\s\S]*?```/g, " ")
		.replace(/`[^`\n]*`/g, " ")
		.replace(/faster[-_](?:whisper|than)/gi, " ");
	// Turkish lowercases I to ı: fold both spellings so an upper-case message matches too.
	const folded = prose.replace(/İ/g, "i").replace(/I/g, "ı").toLowerCase();
	return HURRY_PATTERNS.some((pattern) => pattern.test(folded));
}

/** Granted once, with the message that asked for speed. */
export const HURRY_NOTE =
	"The user wants speed now. Finish the open demands with the fewest steps: no new surveys, no optional checks or polish, one final check of what changed, then report. Stop subagents whose part is no longer needed.";

/** Whole minutes, rounded; at least 1 once the run has any time. */
export function wholeMinutes(ms: number): number {
	return ms > 0 ? Math.max(1, Math.round(ms / 60_000)) : 0;
}

const compactTokens = (tokens: number): string =>
	tokens >= 1_000_000 ? `${Number((tokens / 1_000_000).toFixed(2))}M` : tokens >= 1000 ? `${Math.round(tokens / 1000)}k` : String(Math.round(tokens));

/** Spend as people read it: `$1.24`, `$0.034`, `$0.0004`; empty for an amount that rounds to nothing. */
const money = (usd: number): string => {
	const text = usd >= 0.1 ? usd.toFixed(2) : usd >= 0.001 ? usd.toFixed(3) : usd.toFixed(4);
	return Number(text) > 0 ? `$${text}` : "";
};

/** `Sat 14 Nov 2026, 16:02 (Europe/Istanbul).` in the session's own zone. */
function nowText(now: Date, zone: string): string {
	const parts = new Intl.DateTimeFormat("en-GB", {
		timeZone: zone,
		weekday: "short",
		day: "numeric",
		month: "short",
		year: "numeric",
	}).formatToParts(now);
	const pick = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
	const time = new Intl.DateTimeFormat("en-GB", { timeZone: zone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(now);
	return `Now: ${pick("weekday")} ${pick("day")} ${pick("month")} ${pick("year")}, ${time} (${zone}).`;
}

export interface SessionFactsInput {
	now: Date;
	zone: string;
	/** Measured session spend; absent when no price is known or the plan is flat. */
	usd?: number;
	/** `context 41k of 128k tokens`. */
	context?: string;
	/** Share of prompt tokens served from the provider cache. */
	cachePercent?: number;
	lastRun?: { minutes: number; usd?: number };
	/** The folder this session is in and what it is, computed from the machine. */
	where?: string;
	slow?: string;
	/** The machine: OS, CPUs, memory, GPU, disk, display and key tools; sent once per session. */
	machine?: string;
	/** Installed guides that match the request; the line is left out when there are none. */
	guides?: readonly CatalogSkill[];
	/** The `skills` tool is active: matched guides are named as skills to look up instead of files to read. */
	skillsAvailable?: boolean;
	/** The picked example libraries for visual work, as one complete sentence. */
	examples?: string;
	/** What the model must know about the host: set on Windows only. */
	platformNote?: string;
	/** `GPT quota: 18% of the week used`, for a session on the ChatGPT subscription. */
	quota?: string;
}

/** `name: description clipped at a word (file)`, as the facts line lists a guide. */
function guideText(skill: CatalogSkill): string {
	const flat = skill.description.replace(/\s+/g, " ").trim();
	const description = flat.length > 110 ? `${flat.slice(0, 109).replace(/\s+\S*$/, "")}…` : flat;
	return `${skill.name}: ${description} (${skill.file})`;
}

/** Windows has no bubblewrap, so the harness folder is protected by what a command may name. */
export function windowsFact(platform: NodeJS.Platform = process.platform, agentDir: string = AGENT_ROOT): string | undefined {
	return platform === "win32" ? `Windows: commands run without the Linux sandbox. Never change files under ${agentDir}.` : undefined;
}

/** The stored facts line: unknown figures drop out, the time is always there. */
export function sessionFactsText(input: SessionFactsInput): string {
	const pieces = [
		input.usd === undefined ? "" : money(input.usd),
		input.context ?? "",
		input.cachePercent === undefined ? "" : `cache hits ${Math.round(input.cachePercent)}%`,
	].filter(Boolean);
	let line = nowText(input.now, input.zone);
	if (pieces.length) line += ` Session: ${pieces.join(", ")}.`;
	if (input.lastRun) {
		const spend = input.lastRun.usd === undefined ? "" : money(input.lastRun.usd);
		line += ` Last run: ${input.lastRun.minutes} min${spend ? `, ${spend}` : ""}.`;
	}
	if (input.quota) line += ` ${input.quota}.`;
	if (input.where) line += `\n${input.where}`;
	if (input.machine) line += `\n${input.machine}`;
	if (input.slow) line += `\n${input.slow}`;
	if (input.platformNote) line += `\n${input.platformNote}`;
	const guides = input.guides?.length && input.skillsAvailable
		? `\n${skillsReminder(input.guides.map((guide) => guide.name))}`
		: input.guides?.length
		? `\nGuides that match this request (read the ones that bear on it before choosing the approach): ${input.guides.map(guideText).join("; ")}`
		: "";
	const examples = input.examples ? `\n${input.examples}` : "";
	return line + guides + examples;
}

/**
 * The guides that fit what the user asked. A goal kickoff is matched on the
 * goal sentence only: its criteria and standards would match every skill. The
 * line is advisory, so a failure here leaves it out and not the facts.
 */
function matchingGuidesFor(event: any): CatalogSkill[] {
	try {
		const prompt = typeof event?.prompt === "string" ? event.prompt : "";
		const words = goalUserWords(prompt);
		return matchingGuides(catalogSkills(event), words === undefined ? prompt : goalAssignment(words));
	} catch {
		return [];
	}
}

/**
 * The note for a message steered into a running agent: the guides that fit the
 * added words and were not named to this session yet, and the design scale
 * when the words raise it. A steer gets no facts line, so without this a
 * demand added mid-run would be the only one worked without its guides.
 */
export function steerNoteText(guides: readonly CatalogSkill[], scale?: ExampleScale, skillsAvailable = false): string {
	const parts: string[] = [];
	if (guides.length && skillsAvailable) parts.push(skillsReminder(guides.map((guide) => guide.name)));
	else if (guides.length) parts.push(`Guides that match what the user just added (read the ones that bear on it before working on that part): ${guides.map(guideText).join("; ")}`);
	if (scale) parts.push(`Change scale the added words imply: ${scale} (${EXAMPLE_SCALE_DESCRIPTIONS[scale]}).`);
	return parts.join("\n");
}

/** The example pick may take this long; a slow judge falls back to the static pick. */
export const DESIGN_EXAMPLES_TIMEOUT_MS = 3_500;
const MAX_EXAMPLE_CANDIDATES = 12;
/** The static pick for a clearly visual request when the judge abstains or fails. */
const STATIC_EXAMPLE_IDS = ["scrolltide:landing-pages", "scrolltide:heroes", "refero"];

export interface ExampleCandidate {
	/** Short id the judge chooses among. */
	id: string;
	/** Where to read it: an installed reference file or a public URL. */
	path: string;
	/** What it offers, for the judge's choice. */
	about: string;
}

const SCROLLTIDE_REFERENCES: ReadonlyArray<readonly [string, string]> = [
	["landing-pages", "whole pages told on the scrollbar"],
	["heroes", "first screens people remember"],
	["3d-websites", "pages built around a 3D scene"],
	["components", "buttons, cards, loaders, navigation and text with a physical idea"],
	["sections", "features, pricing, contact, call to action and footer sections"],
	["shaders", "moving gradient, aurora, metal, halftone and fluid backgrounds"],
	["ui-screens", "dashboard, finance and commerce app screens"],
];

/** Uncommon Web families, with the words that make each one relevant. */
const UNCOMMON_REFERENCES: ReadonlyArray<readonly [string, string, string]> = [
	["dither-pixel-ascii", "1-bit screens, halftone, newsprint, CRT and live ASCII", "dither ascii 1-bit pixel crt halftone newsprint screen"],
	["text-mode-braille-graphics", "characters as pictures: braille, glyph maps, terminal UI", "braille terminal text characters glyph banner"],
	["paper-shaders-in-depth", "shader fills, filters and borders for product UI", "paper shader filter border card"],
	["typography-text", "text split, scrambled, annotated, hand-written or set like print", "type typography text headline font letter heading"],
	["shaders-webgl-3d", "GPU backdrops: globes, fluid, gradients with depth", "shader webgl gpu 3d globe fluid gradient background hero"],
	["materials-3d-splats", "refracting glass, soft surfaces and 3D scenes", "glass surface material splat 3d product"],
	["visual-effects-generative-art", "glitch, generative patterns and low-poly fields", "glitch generative pattern effect visual noise"],
	["audio-visual-feedback", "music visualisers and feedback loops", "audio music visualiser sound feedback"],
	["generative-art-plotters", "ink landscapes, plotter lines, pigment and procedural plants", "ink landscape plotter pigment plant drawing art"],
	["data-maps-graphs-as-art", "data as the picture: flight arcs, graphs, projections", "map graph chart data projection flight network"],
	["hand-drawn-sketchy", "wobbly, sketched shapes, charts and whiteboards", "sketch hand-drawn wobbly whiteboard drawing"],
	["retro-os-themed-css", "a whole operating-system look as a stylesheet", "retro operating system os window desktop 90s"],
	["css-only-stylesheets", "CSS paint worklets, patterns, foil and typographic stylesheets", "css pattern foil stylesheet paint"],
	["motion-physics-interaction", "springs, timelines, layout transitions and smooth scroll", "motion animation spring transition scroll interaction"],
	["scroll-pages-transitions", "page curls, folds, zooming and scrollytelling", "scroll scrollytelling page transition curl fold zoom"],
	["physics-simulation", "water, cloth and rigid bodies that behave like matter", "physics water cloth rigid body simulation"],
	["tactile-odd-widgets", "split-flap boards, knobs, counters and brushes", "widget split-flap knob counter brush interactive control"],
	["react-component-registries", "copy-in React components and the usual primitives", "react component registry ui"],
	["react-bits-in-depth", "animated React components installed as editable source", "react animated component motion"],
	["opinionated-component-kits", "component kits with an identity: 8-bit, neo-brutalist, with sound", "component kit 8-bit brutalist sound"],
	["creative-coding-sound", "sketchbooks, live-coded visuals and tiny engines", "creative coding live sketch engine"],
	["music-synths-notation", "synths, trackers, sheet music and tabs", "music synth tracker sheet tabs"],
	["games-consoles-emulators", "small game engines, fantasy consoles and emulators", "game console emulator engine"],
];

/** Up to three Uncommon Web families whose own vocabulary appears in the request. */
export function uncommonReferencesFor(prompt: string): string[] {
	const words = new Set(String(prompt ?? "").toLowerCase().match(/[a-z0-9]+/g) ?? []);
	return UNCOMMON_REFERENCES
		.map(([id, , terms]) => ({ id, hits: terms.split(" ").filter((term) => words.has(term)).length }))
		.filter((entry) => entry.hits > 0)
		.sort((a, b) => b.hits - a.hits)
		.slice(0, 3)
		.map((entry) => entry.id);
}

/** The installed skill's directory, with a trailing slash, from the prompt catalogue. */
function skillReferenceRoot(event: any, name: string): string | undefined {
	const skill = catalogSkills(event).find((entry) => entry.name === name);
	if (!skill) return undefined;
	const file = String(skill.file).replaceAll("\\", "/");
	const slash = file.lastIndexOf("/");
	return slash >= 0 ? file.slice(0, slash + 1) : undefined;
}

/** The example index for this request: the scrolltide files, the relevant Uncommon Web families, the galleries and Refero. */
export function exampleCandidates(event: any, prompt: string): ExampleCandidate[] {
	const candidates: ExampleCandidate[] = [];
	const scrolltide = skillReferenceRoot(event, "scrolltide");
	if (scrolltide) {
		for (const [id, about] of SCROLLTIDE_REFERENCES) {
			candidates.push({ id: `scrolltide:${id}`, path: `${scrolltide}references/${id}.md`, about });
		}
	}
	const uncommon = skillReferenceRoot(event, "uncommon-web");
	if (uncommon) {
		for (const id of uncommonReferencesFor(prompt)) {
			const about = UNCOMMON_REFERENCES.find((entry) => entry[0] === id)?.[1] ?? id;
			candidates.push({ id: `uncommon:${id}`, path: `${uncommon}references/${id}.md`, about });
		}
	}
	const design = skillReferenceRoot(event, "ui-design");
	if (design) {
		candidates.push({ id: "ui-design:galleries", path: `${design}references/patterns.md`, about: "navigation bar, footer and call-to-action galleries" });
	}
	candidates.push({ id: "refero", path: "https://styles.refero.design/", about: "written style systems of real products" });
	return candidates.slice(0, MAX_EXAMPLE_CANDIDATES);
}

/**
 * One line naming the example libraries to open. The judge picks the best one
 * and an optional second; a failure, timeout or abstention falls back to
 * landing pages, heroes and Refero. The line is advisory and never blocks the
 * turn beyond its 3.5 s deadline.
 */
const SCALE_ORDER: readonly ExampleScale[] = ["keep-design", "polish", "improve", "redesign", "fresh-build"];
/** An explicit wish to keep the existing design, in English or Turkish. */
const KEEP_DESIGN_ASKED: readonly RegExp[] = [
	/\bkeep (?:the )?(?:design|layout|colou?rs?)(?: as (?:it is|is|they are))?\b/i,
	/\b(?:don'?t|do not) change (?:the )?(?:design|layout|colou?rs?)\b/i,
	/\bonly polish\b/i,
	/\bjust a small fix\b/i,
	/\b(?:tasar[ıi]m|d[üu]zen|renkler)\s+(?:ayn[ıi] kals[ıi]n|de[ğg]i[şs]mesin)\b/i,
	/\btasar[ıi]ma dokunma\b/i,
	/\bsadece k[üu][çc][üu]k bir d[üu]zeltme\b/i,
];

/**
 * The scale the user's own wording sets, by the rule the working notes give the
 * model: "redesign", "from scratch" or a big, complete improvement is the
 * boldest; "improve" and "better design" bring visible gains; "polish", "clean
 * up" and "tidy" keep layout and palette. It stands in when the judge gives no
 * scale, so a slow judge cannot turn a redesign into the default.
 */
const WORDING_SCALES: ReadonlyArray<[ExampleScale, RegExp]> = [
	["redesign", /\b(?:re-?design\w*|from scratch|overhaul\w*|revamp\w*|renovat\w+|remake|remade|(?:big|huge|massive|major|complete|total|tremendous)\s+(?:improvement|change|makeover|upgrade)|(?:completely|totally|tremendously|deeply|massively|radically|drastically)\s+(?:improve|renovate|rework|change|rethink|new)\w*|(?:much|far|way|a lot|10x)\s+(?:better|easier)|amazing|stunning|yeniden tasarla\w*|ba[şs]tan (?:yap|tasarla)\w*|[çc]ok daha iyi)/i],
	["improve", /\b(?:improv\w+|better (?:design|ui|ux|look\w*|interface)|moderni[sz]e\w*|make (?:it|this|them) (?:look )?better|iyile[şs]tir\w*|g[üu]zelle[şs]tir\w*)/i],
	["polish", /\b(?:polish(?:ing)?(?! ?ed)\b|clean(?:ing)?[ -]?up|tidy(?:ing)?(?: up)?\b|cilala\w*|toparla\w*)/i],
];
/** What a scale word has to be said about: a sentence that grades the backend sets no design scale. */
const VISUAL_NOUN = /\b(?:ui|ux|design\w*|interface|look\w*|layout|page|site|website|app|screen|visual\w*|dashboard|theme|styl\w+|aesthetic\w*|colou?rs?|header|footer|sidebar|navbar|menu|hero|spacing|typography|fonts?|buttons?|icons?|tasar[ıi]m\w*|aray[üu]z\w*|sayfa\w*|g[öo]r[üu]n[üu]m\w*)\b/i;
export function scaleFromWording(request: string): ExampleScale | undefined {
	const sentences = request.slice(0, 3000).split(/[.!?\n]+/).filter((sentence) => VISUAL_NOUN.test(sentence));
	return WORDING_SCALES.find(([, pattern]) => sentences.some((sentence) => pattern.test(sentence)))?.[0];
}

/**
 * The boldest design scale this session has judged, held across prompts. A
 * later complaint never lowers it; only an explicit wish to keep the design
 * does. Reset where the session's other per-session state is reset.
 */
export function designScaleMemory(): {
	remember: (prompt: string) => (judged?: ExampleScale) => ExampleScale | undefined;
	get: () => ExampleScale | undefined;
	reset: () => void;
} {
	let held: ExampleScale | undefined;
	return {
		remember: (prompt) => (judged) => {
			if (KEEP_DESIGN_ASKED.some((pattern) => pattern.test(prompt))) held = "keep-design";
			else if (judged && (!held || SCALE_ORDER.indexOf(judged) > SCALE_ORDER.indexOf(held))) held = judged;
			return held;
		},
		get: () => held,
		reset: () => { held = undefined; },
	};
}

export async function pickExampleLine(
	candidates: readonly ExampleCandidate[],
	request: string,
	judge: JudgeFn | undefined,
	signal?: AbortSignal,
	rememberScale?: (judged?: ExampleScale) => ExampleScale | undefined,
): Promise<string | undefined> {
	if (!candidates.length) return undefined;
	const byId = new Map(candidates.map((candidate) => [candidate.id, candidate]));
	const judged = await askTypedDecision(
		"design-examples",
		{
			state: {
				request: request.slice(0, 1500),
				examples: candidates.map((candidate) => `${candidate.id} = ${candidate.about}`).join("; "),
			},
			candidates: candidates.map((candidate) => candidate.id),
		},
		{ judge, signal },
	);
	const picked: string[] = [];
	let scale: ExampleScale | undefined;
	let effective: ExampleScale | undefined;
	if (judged.ok) {
		const best = typeof judged.verdict?.best === "string" ? judged.verdict.best : "";
		const second = typeof judged.verdict?.second === "string" ? judged.verdict.second : "";
		const judgedScale = judged.verdict?.scale;
		if (typeof judgedScale === "string" && Object.hasOwn(EXAMPLE_SCALE_DESCRIPTIONS, judgedScale)) scale = judgedScale as ExampleScale;
		scale ??= scaleFromWording(request);
		effective = rememberScale ? rememberScale(scale) : scale;
		const rawPicks = judged.verdict?.picks;
		const wide = Array.isArray(rawPicks) ? rawPicks.filter((id): id is string => typeof id === "string") : [];
		// A bold scale names up to four, already ranked, with one index that has a point of view among them.
		if (effective && BOLD_EXAMPLE_SCALES.has(effective) && wide.length) picked.push(...wide);
		else {
			if (best) picked.push(best);
			if (second && second !== best) picked.push(second);
		}
	}
	else {
		scale = scaleFromWording(request);
		effective = rememberScale ? rememberScale(scale) : scale;
	}
	const bold = effective !== undefined && BOLD_EXAMPLE_SCALES.has(effective);
	let ids = [...new Set(picked)].filter((id) => byId.has(id)).slice(0, bold ? MAX_BOLD_PICKS : 2);
	if (!ids.length) ids = STATIC_EXAMPLE_IDS.filter((id) => byId.has(id));
	if (!ids.length) return undefined;
	const paths = ids.map((id) => byId.get(id)!.path);
	const galleries = byId.get("ui-design:galleries")?.path;
	const guide = galleries ? `It reads ${galleries.replace(/patterns\.md$/, "bold-redesign.md")} first: it says how this kind of request is worked and lists every gallery, example and library. ` : "";
	const tail = effective === "keep-design"
		? "Keep the existing design; use the examples only for the detail being fixed. The taste agent gives the verdict after the last change."
		: bold
			? `The safe, familiar page is the failure here. Start with the taste agent in direction mode and give it these examples as a starting point. ${guide}It opens at least three live in the browser, from different sources and past the first familiar one, checks them against the current state of the art, commits to one strong idea that suits this brand (3D, scroll motion, a shader, kinetic type or a tactile part where it serves; a tool people work in daily keeps a stable layout) and names what it took from each. Build to its direction, then run it for the verdict and iterate on the screenshot until it passes: a first pass that looks nice is usually the median.`
			: "The taste agent decides what to take from them and gives the verdict after the last change; build to its direction and iterate on screenshots.";
	let line = `Examples for this request: ${paths.join(", ")}. ${tail}`;
	if (effective) line += ` Change scale the request implies: ${effective} (${EXAMPLE_SCALE_DESCRIPTIONS[effective]}); ${bold
		? "the name, the logo and what the product says stay unless asked; nothing else is kept only because it is there."
		: "the logo stays unless asked, and colors and layout stay unless the scale or the user says otherwise."}`;
	return line;
}

/**
 * The example line for a message that reads as visual work, and nothing for
 * any other message. Clear visual vocabulary needs no judge to enter; the
 * judge only picks among the installed examples.
 */
export async function designExamplesLineFor(event: any, judge: JudgeFn | undefined, rememberScale?: (judged?: ExampleScale) => ExampleScale | undefined): Promise<string | undefined> {
	// Examples are chosen for what the user asked, not for the criteria and standards a goal kickoff wraps around it.
	const prompt = goalRequestText(typeof event?.prompt === "string" ? event.prompt : "");
	if (uiPromptCue(prompt).strength !== "strong") return undefined;
	const candidates = exampleCandidates(event, prompt);
	if (!candidates.length) return undefined;
	const deadline = AbortSignal.timeout(DESIGN_EXAMPLES_TIMEOUT_MS);
	const signal = event?.signal ? AbortSignal.any([event.signal, deadline]) : deadline;
	try {
		return await pickExampleLine(candidates, prompt, judge, signal, rememberScale);
	} catch {
		return undefined;
	}
}

/** Only the limits that are switched on. */
export const limitText = (limits: RunBudget, joiner: string): string =>
	[limits.softMinutes > 0 ? `${limits.softMinutes} min` : "", limits.softUsd > 0 ? `$${Math.round(limits.softUsd * 100) / 100 === limits.softUsd ? limits.softUsd.toFixed(2) : limits.softUsd}` : ""]
		.filter(Boolean)
		.join(joiner);

interface Run {
	/** Session spend when the user's message arrived; 0 before anything was priced. */
	startedUsd: number | undefined;
	limits: RunBudget;
	activeMs: number;
	lastEventAt: number;
	/** Spend of this run as last measured. */
	usd: number | undefined;
	/** The user's message, which a course check judges the run against. */
	request: string;
	/** What the run has done lately, for the course check. */
	watch: CourseWatch;
	/** When the next course check is due, in this run's spend and minutes. */
	checkpoint: Checkpoint;
	/** A course check is in flight; at most one at a time. */
	checking: boolean;
	/** True between the end of the agent's work and its next start: waiting for the user is not run time. */
	resting: boolean;
}

export default function sessionFacts(pi: ExtensionAPI): void {
	if (process.env.PI_SUBAGENT_CHILD === "1") return;

	let run: Run | undefined;
	let runOwner: object | undefined;
	let lastRun: { minutes: number; usd?: number } | undefined;
	/**
	 * True while the last input was a human message that no run has started
	 * for yet. A steering or follow-up message joins the run in progress
	 * without a new start, and a refused prompt never starts one; neither may
	 * leave its line behind for a message the harness sends later.
	 */
	let pending: { signal?: AbortSignal } | undefined;
	/** True once the speed note reached this run, on either path. */
	let hurrySent = false;
	/** The boldest design scale judged in this session; a complaint never lowers it. */
	const designScale = designScaleMemory();
	/** The catalogue of the last started run and the guides already named, so a steer names only new ones. */
	let catalog: CatalogSkill[] = [];
	const guidesNamed = new Set<string>();
	const steerNote = (text: string): string => {
		const fresh = matchingGuides(catalog, text).filter((skill) => !guidesNamed.has(skill.file));
		for (const skill of fresh) guidesNamed.add(skill.file);
		const before = designScale.get();
		const worded = uiPromptCue(text).strength === "strong" ? scaleFromWording(text) : undefined;
		const held = designScale.remember(text)(worded);
		return steerNoteText(fresh, held !== before ? held : undefined, pi.getActiveTools?.().includes("skills") === true);
	};
	const pace = new Pace();
	const subagentSpans: SubagentSpan[] = [];
	const subagentOut = (): boolean => subagentSpans.some((span) => span.end === undefined);
	/** One started event per run; a `tasks` list or a parallel chain launches several children at once. */
	const childCountOf = (event: any): number => {
		const groups = Array.isArray(event?.parallelGroups) ? event.parallelGroups : [];
		const widest = Math.max(0, ...groups.map((group: any) => Number(group?.count) || 0));
		return widest > 0 ? widest : 1;
	};
	const startSubagent = (key: string, children: number): void => {
		if (!key) return;
		const start = Date.now();
		const count = Math.min(Math.max(1, Math.trunc(children)), MAX_SUBAGENT_SPANS);
		for (let index = 0; index < count; index++) subagentSpans.push({ key, start });
		while (subagentSpans.length > MAX_SUBAGENT_SPANS) subagentSpans.shift();
	};
	const endSubagent = (key: string, durationMs: number, results?: unknown): void => {
		if (!key) return;
		const now = Date.now();
		let closed = false;
		for (const span of subagentSpans) {
			if (span.key === key && span.end === undefined) {
				span.end = now;
				closed = true;
			}
		}
		if (closed) return;
		// A run first seen at its completion (a recovered or detached result) still
		// has a measured length; without one it cannot be placed in a window.
		if (!Number.isFinite(durationMs) || durationMs < 0) return;
		const children = Array.isArray(results) && results.length > 0 ? Math.min(results.length, MAX_SUBAGENT_SPANS) : 1;
		for (let index = 0; index < children; index++) subagentSpans.push({ key, start: now - durationMs, end: now });
		while (subagentSpans.length > MAX_SUBAGENT_SPANS) subagentSpans.shift();
	};
	/** The Where line as last sent. Read from the machine on every prompt (branch and uncommitted files move), sent only when its text changed. */
	let whereSent: string | undefined;
	let slowSent = false;
	let machineSent = false;
	/** True once this project is known to have a slow command: only then is a quick command worth a look at the store. */
	let slowKnown = false;
	const roots = new Map<string, string>();
	const projectKey = (cwd: string): string => {
		let root = roots.get(cwd);
		if (root === undefined) { root = repoRoot(cwd) ?? cwd; roots.set(cwd, root); }
		return root;
	};
	const bashCalls = new Map<string, { at: number; command: string; cwd: string }>();
	const whereFor = (cwd: string): string | undefined => {
		const line = whereLine(cwd);
		if (line === whereSent) return undefined;
		whereSent = line;
		return line;
	};

	const entriesOf = (ctx: any): any[] => {
		try {
			const entries = ctx?.sessionManager?.getAccountingEntries?.() ?? ctx?.sessionManager?.getEntries?.();
			if (Array.isArray(entries)) return entries;
			const branch = ctx?.sessionManager?.getBranch?.();
			return Array.isArray(branch) ? branch : [];
		} catch {
			return [];
		}
	};
	/** Measured session spend; undefined when the price or the plan makes it unknown. */
	const sessionUsd = createSpendMeter();
	const refreshUsd = (total: number | undefined): number | undefined => {
		if (!run) return undefined;
		run.usd = total === undefined || run.startedUsd === undefined ? undefined : Math.max(0, total - run.startedUsd);
		return run.usd;
	};
	/** Count the time since the last event of this run; a longer gap is idle. */
	const touch = (): void => {
		if (!run) return;
		const now = Date.now();
		const gap = now - run.lastEventAt;
		if (!run.resting && gap > 0 && gap <= GAP_MS) run.activeMs += gap;
		run.lastEventAt = now;
	};

	// /budget reads the live run from here; each extension has its own copy of
	// this module, so the symbol on globalThis is the one shared place.
	const readRun = (ctx?: any) => {
		if (!run || ctx && ctx.sessionManager !== runOwner) return undefined;
		if (ctx) {
			touch();
			refreshUsd(sessionUsd(ctx));
		}
		return { minutes: wholeMinutes(run.activeMs), usd: run.usd, limits: run.limits, budget: limitText(run.limits, " / ") };
	};
	(globalThis as any)[RUN_STATE] = readRun;

	const reset = (): void => {
		run = undefined;
		runOwner = undefined;
		lastRun = undefined;
		pending = undefined;
		hurrySent = false;
		designScale.reset();
		guidesNamed.clear();
		whereSent = undefined;
		slowSent = false;
		machineSent = false;
		slowKnown = false;
		roots.clear();
		bashCalls.clear();
		subagentSpans.length = 0;
		pace.end(PACE_SESSION);
	};
	pi.on("session_start", reset);
	pi.on("session_switch", reset);
	pi.on("session_tree", reset);
	/**
	 * A session that may run on the ChatGPT subscription refreshes the shared
	 * quota reading in the background: at its start, where the first reading is
	 * its baseline ("this session +N" counts from there), and at each human
	 * message. Without a credential nothing is asked. True when the session
	 * uses the subscription.
	 */
	const refreshQuota = (ctx: any, team: Parameters<typeof usesCodex>[0] | undefined): boolean => {
		try {
			if (!team || !usesCodex(team, ctx?.model)) return false;
			void readCodexUsageFor(ctx);
			return true;
		} catch {
			return false;
		}
	};
	const baselineQuota = (_event: any, ctx: any): void => {
		try {
			refreshQuota(ctx, loadTeamConfig(ctx?.cwd ?? process.cwd()).team);
		} catch {
			/* invalid team settings are reported where they are edited */
		}
	};
	pi.on("session_start", baselineQuota);
	pi.on("session_switch", baselineQuota);
	// A compacted history may no longer hold the line that was sent.
	pi.on("session_compact", () => { whereSent = undefined; slowSent = false; machineSent = false; guidesNamed.clear(); });
	pi.on("session_shutdown", () => {
		reset();
		try {
			if ((globalThis as any)[RUN_STATE] === readRun) delete (globalThis as any)[RUN_STATE];
		} catch {
			/* a closing session leaves no state behind that matters */
		}
	});

	// Subagent spans feed the pace note's average and its "is one still out"
	// check. A failure here must never reach the subagent's own run.
	try {
		pi.events.on("subagent:async-started", (event: any) => {
			try {
				startSubagent(String(event?.id ?? ""), childCountOf(event));
			} catch {
				/* the pace is advisory */
			}
		});
		pi.events.on("subagent:async-complete", (event: any) => {
			try {
				endSubagent(String(event?.runId ?? event?.id ?? ""), Number(event?.durationMs), event?.results);
			} catch {
				/* the pace is advisory */
			}
		});
		pi.events.on("subagent:process-terminal", (event: any) => {
			try {
				endSubagent(String(event?.runId ?? ""), Number.NaN);
			} catch {
				/* the pace is advisory */
			}
		});
	} catch {
		/* an older runtime without the event bus leaves the note off */
	}

	pi.on("input", (event: any) => {
		try {
			if (event?.source === "extension") {
				pending = undefined;
				return undefined;
			}
			pace.human(PACE_SESSION, subagentOut());
			const steer = (event?.source === "interactive" || event?.source === "rpc") && Boolean(event?.streamingBehavior);
			if (steer) {
				if (!hurrySent && hurryRequested(event?.originalText ?? event?.text)) {
					hurrySent = true;
					void Promise.resolve(
						pi.sendMessage({ customType: HURRY_NOTE_TYPE, content: HURRY_NOTE, display: false }, { deliverAs: "steer" }),
					).catch(() => { /* optional guidance */ });
				}
				const note = steerNote(String(event?.originalText ?? event?.text ?? ""));
				if (note) {
					void Promise.resolve(
						pi.sendMessage({ customType: STEER_NOTE_TYPE, content: note, display: false }, { deliverAs: "steer" }),
					).catch(() => { /* optional guidance */ });
				}
				return undefined;
			}
			pending = { signal: event?.signal };
		} catch {
			/* facts are advisory; a failure must not break the prompt */
		}
		return undefined;
	});

	pi.on("before_agent_start", async (event: any, ctx: any) => {
		try {
			touch();
			if (run) run.resting = false;
			const input = pending;
			pending = undefined;
			if (!input) {
				// No person typed this run: a subagent result or another extension
				// woke the agent. The wait since the last run ended is measured here,
				// and the note is one the model should read before waiting again.
				const note = pace.machine(PACE_SESSION, subagentSpans);
				return note ? { message: { customType: PACE_NOTE_TYPE, content: note, display: false } } : undefined;
			}
			if (input.signal?.aborted) return undefined;
			const entries = entriesOf(ctx);
			const spend = sessionUsd(ctx, entries);
			if (run) {
				const lastSpend = refreshUsd(spend);
				lastRun = { minutes: wholeMinutes(run.activeMs), ...(lastSpend === undefined ? {} : { usd: lastSpend }) };
			}
			let limits: RunBudget = DEFAULT_TEAM_CONFIG.run;
			let team: TeamSettings | undefined;
			try {
				const config = loadTeamConfig(ctx?.cwd ?? process.cwd());
				limits = config.run;
				team = config.team;
			} catch { /* use defaults */ }
			hurrySent = false;
			run = { startedUsd: ctx?.sessionManager?.isAccountingIncomplete?.() ? undefined : spend ?? 0, limits, activeMs: 0, lastEventAt: Date.now(), usd: undefined, request: goalRequestText(typeof event?.prompt === "string" ? event.prompt : ""), watch: new CourseWatch(), checkpoint: firstCheckpoint(limits), checking: false, resting: false };
			runOwner = ctx?.sessionManager;
			const usage = typeof ctx?.getContextUsage === "function" ? ctx.getContextUsage() : undefined;
			const window = Number(ctx?.model?.contextWindow);
			const tokens = usage?.tokens === null ? Number.NaN : Number(usage?.tokens);
			const context = Number.isFinite(tokens) && tokens > 0 && Number.isFinite(window) && window > 0
				? `context ${compactTokens(tokens)} of ${compactTokens(window)} tokens`
				: undefined;
			let cachePercent: number | undefined;
			try {
				const metrics = collectSessionMetrics(entries);
				if (metrics.cacheRead > 0 && metrics.cacheRate !== null) cachePercent = metrics.cacheRate;
			} catch {
				/* no usable cache data: the figure stays out */
			}
			const prompt = goalRequestText(typeof event?.prompt === "string" ? event.prompt : "");
			const rememberScale = designScale.remember(prompt);
			const examples = await designExamplesLineFor(event, (site, state, questions, options) =>
				askJev(site, state, questions, { pi, signal: options?.signal, timeoutMs: DESIGN_EXAMPLES_TIMEOUT_MS }), rememberScale);
			// An explicit wish to keep the design registers even when the prompt is not read as visual work.
			rememberScale(undefined);
			catalog = catalogSkills(event);
			const guides = matchingGuidesFor(event);
			for (const skill of guides) guidesNamed.add(skill.file);
			let slow: string | undefined;
			if (!slowSent) {
				slowSent = true;
				try { slow = slowLine(loadSlowStore(slowStoreFile(getAgentDir())), projectKey(ctx?.cwd ?? process.cwd()), new Date()) || undefined; slowKnown ||= Boolean(slow); } catch { /* advisory */ }
			}
			let machine: string | undefined;
			if (!machineSent) {
				machineSent = true;
				try { machine = machineLine(probeMachine(ctx?.cwd ?? process.cwd())); } catch { /* advisory */ }
			}
			const content = sessionFactsText({
				now: new Date(),
				zone: resolveTimeZone().zone,
				usd: spend,
				context,
				cachePercent,
				lastRun,
				where: whereFor(ctx?.cwd ?? process.cwd()),
				slow,
				machine,
				guides,
				skillsAvailable: pi.getActiveTools?.().includes("skills") === true,
				examples,
				quota: refreshQuota(ctx, team) ? codexQuotaText(sessionIdOf(ctx)) : undefined,
			});
			const hurry = hurryRequested(event?.prompt) ? `\n${HURRY_NOTE}` : "";
			if (hurry) hurrySent = true;
			return { message: { customType: CUSTOM_TYPE, content: content + hurry, display: false } };
		} catch {
			return undefined;
		}
	});

	pi.on("turn_end", (_event: any, ctx: any) => {
		try {
			pace.working(PACE_SESSION);
			touch();
			if (run) refreshUsd(sessionUsd(ctx));
		} catch {
			/* timing is advisory */
		}
	});
	pi.on("agent_end", () => {
		pending = undefined;
		try {
			pace.stopped(PACE_SESSION);
			touch();
			if (run) run.resting = true;
			// The run is over: a run the harness starts next may be hurried again.
			hurrySent = false;
		} catch {
			/* timing is advisory */
		}
	});

	pi.on("tool_call", (event: any, ctx: any) => {
		try { if (event.toolName === 'bash' && typeof event.toolCallId === 'string' && typeof event.input?.command === 'string') bashCalls.set(event.toolCallId, { at: Date.now(), command: event.input.command, cwd: ctx?.cwd ?? process.cwd() }); } catch { /* advisory */ }
	});
	pi.on("tool_result", (event: any) => {
		const call = bashCalls.get(event.toolCallId);
		bashCalls.delete(event.toolCallId);
		if (!call) return;
		try {
			const ms = Date.now() - call.at;
			if (ms < SLOW_MS && !slowKnown) return;
			slowKnown = true;
			const file = slowStoreFile(getAgentDir());
			const store = loadSlowStore(file);
			if (recordDuration(store, projectKey(call.cwd), call.command, ms, new Date())) saveSlowStore(file, store);
			const note = slowResultNote(ms);
			if (note) return { content: [...(event.content ?? []), { type: 'text' as const, text: note }] };
		} catch { /* advisory */ }
	});
	pi.on("tool_result", async (event: any, ctx: any) => {
		try {
			pace.working(PACE_SESSION);
			if (!run) return undefined;
			touch();
			run.watch.record(String(event?.toolName ?? ""), event?.input, event?.isError === true);
			// An active goal runs its own checkpoints, ceiling and pause (goal.ts).
			if (typeof (globalThis as any)[GOAL_ACTIVE] === "function" && (globalThis as any)[GOAL_ACTIVE]()) return undefined;
			if (run.checking) return undefined;
			const usd = refreshUsd(sessionUsd(ctx));
			run.watch.begin(0);
			const minutes = run.activeMs / 60_000;
			const spiral = run.watch.spiral(usd);
			if (!checkpointDue(run.checkpoint, usd, minutes) && !spiral) return undefined;
			const checking = run;
			checking.checking = true;
			try {
				const result = await runCourseCheck(courseJudge(ctx, pi), {
					request: checking.request, openCriteria: [], calls: checking.watch.recentCalls(), usd, minutes, trigger: spiral?.reason,
					facts: checking.watch.facts(),
				}, ctx?.signal);
				if (run !== checking) return undefined;
				checking.checkpoint = advanceCheckpoint(checking.checkpoint, checking.limits, usd, minutes);
				checking.watch.checked(spiral?.spend);
				const steer = (content: string) => void Promise.resolve(pi.sendMessage({ customType: COURSE_NOTE_TYPE, content, display: true }, { deliverAs: "steer" })).catch(() => { /* the notice reached the user */ });
				if (result.verdict === "off_track") { ctx?.ui?.notify?.(offTrackNotice(usd, minutes, result.reason), "warning"); steer(offTrackSteer(result.reason)); }
				else if (result.verdict === "looping") { ctx?.ui?.notify?.(loopingNotice(usd, minutes, result.reason), "warning"); steer(loopingSteer(result.reason)); }
				else ctx?.ui?.notify?.(checkpointNotice(usd, minutes, result), "info");
			} finally { checking.checking = false; }
		} catch {
			/* a course check is advisory; the run goes on */
		}
		return undefined;
	});
}
