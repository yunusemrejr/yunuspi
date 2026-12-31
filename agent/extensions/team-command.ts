/**
 * /team — the `team` block and the run budget, read and edited in one place.
 *
 * With no argument the command opens a picker over the values loadTeamConfig
 * resolves (the global settings file overridden per key by the project one).
 * A change is written only to the global file, through the settings owner's
 * locked writer, and keeps every key it does not touch. `/team show` prints
 * the same values as text; without a UI that is all the command can do.
 *
 * The extension also guards every model request: while `team.paidVendors` is
 * "block", a request to Claude, GPT or Gemini outside a subscription is stopped
 * before it is sent (see lib/vendor-policy.ts).
 */
import {
	DynamicBorder,
	SettingsManager,
	getAgentDir,
	getSelectListTheme,
	rawKeyHint,
	type ExtensionAPI,
	type ExtensionCommandContext,
} from "@yunuspi/coding-agent";
import { Container, Input, SelectList, Spacer, Text, fuzzyFilter, getKeybindings, visibleWidth } from "@yunuspi/tui";
import {
	BUILTIN_AGENT_ROLES,
	FREE_SETTINGS,
	PAID_VENDOR_SETTINGS,
	SIDE_CALL_PLACES,
	TEAM_ROLES,
	loadTeamConfig,
	readTeamPatch,
	type TeamConfig,
	type TeamPatch,
	type TeamRole,
} from "./lib/team.ts";
import { loadLiveDecisionModelOptions, loadAvailableTypedDecisionModels } from "./lib/decision-models.ts";
import { freeSummary } from "./lib/free-models.ts";
import { tierOptions, type TierOption } from "./lib/model-tiers.ts";
import { paidRouteRefusal, type PolicyModel } from "./lib/vendor-policy.ts";
import { getProjectAgentSettingsPath, getUserAgentSettingsPath } from "./pi-subagents/src/agents/agents.ts";
import { THINKING_LEVELS } from "./pi-subagents/src/shared/model-info.ts";
import { errorText } from "./lib/basics.ts";

export const USAGE = "Usage: /team [show]";

export const ROW_LABELS = {
 helper: "Helper model", legwork: "Legwork model", taste: "Taste model", sublegwork: "Sub-legwork model",
 advisor: "Advisor model", consultant: "Consultant model", judge: "Judge model", decision: "Main advisory decision route",
 decisionSubagent: "Subagent advisory decision route", decisionSubsubagent: "Sub-subagent advisory decision route",
 helperThinking: "Helper thinking ceiling", legworkThinking: "Legwork thinking ceiling",
 sideCalls: "Side calls", free: "Free models", subscriptionPoints: "ChatGPT quota points per session",
 paidVendors: "Paid Claude, GPT and Gemini", minutes: "Run checkpoint: minutes", usd: "Run checkpoint: dollars", ceiling: "Goal ceiling: dollars", roles: "Agent roles",
} as const;

export type TeamRowId = keyof typeof ROW_LABELS;
export const ROW_ORDER: readonly TeamRowId[] = [
	"helper",
	"legwork",
	"taste",
	"sublegwork",
	"advisor",
	"consultant",
	"judge",
	"decision",
	"decisionSubagent",
	"decisionSubsubagent",
	"helperThinking",
	"legworkThinking",
	"sideCalls",
	"free",
	"subscriptionPoints",
	"paidVendors",
	"minutes",
	"usd",
	"ceiling",
	"roles",
];

export interface TeamRow {
	id: TeamRowId;
	label: string;
	value: string;
}

export interface TeamChange {
	row: TeamRowId;
	value: string | number;
	/** The agent whose role changes, for the `roles` row. */
	agent?: string;
}

export type ModelRowId = "helper" | "legwork" | "taste" | "sublegwork" | "advisor" | "consultant" | "judge" | "decision" | "decisionSubagent" | "decisionSubsubagent";
const modelText = (setting: string, inheritText = "same as the session"): string => (setting === "inherit" ? inheritText : setting);
const budgetText = (value: number): string => (value === 0 ? "off" : String(value));

/** Agents whose role can be set here: the built-ins, then any agent the settings already name. */
export function knownAgents(roles: Record<string, TeamRole> = {}): string[] {
	const builtin = Object.keys(BUILTIN_AGENT_ROLES);
	const extra = Object.keys(roles)
		.filter((agent) => !builtin.includes(agent))
		.sort();
	return [...builtin, ...extra];
}

/** The role of every agent that matters here, built-in table with settings merged over it. */
export function effectiveRoles(roles: Record<string, TeamRole> = {}): [string, TeamRole][] {
	return knownAgents(roles).map((agent) => [agent, roles[agent] ?? BUILTIN_AGENT_ROLES[agent] ?? "main"]);
}

/** `freeText` is the live state of the free models; without it the row shows the setting alone. */
export function teamRows(config: TeamConfig, freeText: string = config.team.free): TeamRow[] {
	const { team, run } = config;
	const set = Object.keys(team.roles);
	return ROW_ORDER.map((id) => {
		const label = ROW_LABELS[id];
		switch (id) {
			case "helper":
			case "legwork":
			case "taste":
			case "advisor":
			case "decision":
			case "consultant":
				return { id, label, value: modelText(team[id]) };
			case "decisionSubagent":
				return { id, label, value: modelText(team[id], "same as main decision") };
			case "decisionSubsubagent":
				return { id, label, value: modelText(team[id], "same as subagent decision") };
			case "sublegwork":
				return { id, label, value: modelText(team.sublegwork, "same as legwork") };
			case "judge":
				return { id, label, value: modelText(team.judge, "same as the helper") };
			case "helperThinking":
				return { id, label, value: team.maxThinking.helper };
			case "legworkThinking":
				return { id, label, value: team.maxThinking.legwork };
			case "sideCalls":
				return { id, label, value: team.sideCalls };
			case "free":
				return { id, label, value: freeText };
			case "subscriptionPoints":
				return { id, label, value: budgetText(team.subscriptionPoints) };
			case "paidVendors":
				return { id, label, value: team.paidVendors };
			case "minutes":
				return { id, label, value: budgetText(run.softMinutes) };
			case "usd":
				return { id, label, value: budgetText(run.softUsd) };
			case "ceiling":
				return { id, label, value: budgetText(run.hardUsd) };
			case "roles":
				return {
					id,
					label,
					value: set.length ? set.map((agent) => `${agent}=${team.roles[agent]}`).join(", ") : "built-in",
				};
		}
	});
}

function aligned(rows: [string, string][]): string {
	const width = Math.max(...rows.map(([label]) => visibleWidth(label)));
	return rows.map(([label, value]) => `${label}${" ".repeat(Math.max(0, width - visibleWidth(label)))}  ${value}`).join("\n");
}

/** `/team show`: the effective values as short aligned lines, with no UI. */
export function showText(config: TeamConfig, freeText: string = config.team.free): string {
	const { team, run } = config;
	const rows: [string, string][] = [
		["Helper model", modelText(team.helper)],
		["Legwork model", modelText(team.legwork)],
		["Taste model", modelText(team.taste)],
		["Sub-legwork model", modelText(team.sublegwork, "same as legwork")],
		["Advisor model", team.advisor],
		["Consultant model", team.consultant],
		["Judge model", modelText(team.judge, "same as the helper")],
		["Decision model", team.decision],
		["Subagent decision model", modelText(team.decisionSubagent, "same as main decision")],
		["Sub-subagent decision model", modelText(team.decisionSubsubagent, "same as subagent decision")],
		["Helper thinking ceiling", team.maxThinking.helper],
		["Legwork thinking ceiling", team.maxThinking.legwork],
		["Side calls", team.sideCalls],
		["Free models", freeText],
		["ChatGPT quota points per session", budgetText(team.subscriptionPoints)],
		["Paid Claude, GPT, Gemini", team.paidVendors],
		["Run checkpoint minutes", budgetText(run.softMinutes)],
		["Run checkpoint dollars", budgetText(run.softUsd)],
		["Goal ceiling dollars", budgetText(run.hardUsd)],
	];
	const roles = effectiveRoles(team.roles);
	const roleWidth = Math.max(...roles.map(([agent]) => visibleWidth(agent)));
	const roleLines = roles.map(([agent, role]) => `  ${agent}${" ".repeat(Math.max(0, roleWidth - visibleWidth(agent)))}  ${role}`);
	return [aligned(rows), "Agent roles", ...roleLines].join("\n");
}

/** Options for a model row: the row's own first choice, the tier selectors, every available model, then the stored one. */
export function modelChoices(row: ModelRowId, current: string, models: readonly string[], selectors: readonly string[] = []): string[] {
	if (row === "decision") return [...new Set(["Auto", "Jev only", "Kev only", "Off", ...selectors, ...models, ...(["auto", "jev", "kev", "off"].includes(current) ? [] : [current])])];
	const first = row === "advisor" || row === "consultant" ? "Off" : row === "sublegwork" ? "Same as legwork" : row === "judge" ? "Same as the helper" : "Same as the session";
	const options = [first, ...(["helper", "legwork", "taste", "sublegwork"].includes(row) ? ["Auto"] : [])];
	for (const route of [...selectors, ...models]) if (!options.some((option) => modelChoiceValue(option) === modelChoiceValue(route))) options.push(route);
	if (current !== "inherit" && current !== "off" && !options.some((option) => modelChoiceValue(option) === current)) options.push(current);
	return options;
}

/** The stored value an option stands for. */
export function modelChoiceValue(option: string): string {
	if (option === "Same as the session" || option === "Same as legwork" || option === "Same as the helper") return "inherit";
	if (option === "Auto") return "auto";
	if (option === "Jev only") return "jev";
	if (option === "Kev only") return "kev";
	if (option === "Off") return "off";
	return option;
}

/** A model as the picker searches it: the route plus the display name the registry gives it. */
export interface ModelEntry {
	route: string;
	name?: string;
}

/**
 * The options a search leaves, best first. Every word must appear in the
 * provider, id or name ("codex", "openrouter qwen", "gpt-5"); when no option
 * holds every word, a looser fuzzy match runs so a typo still finds something.
 * An option that starts with the query comes first. The role's first option
 * (session model / off) stays at the top of an empty search.
 */
export function filterModelOptions(options: readonly string[], query: string, names: ReadonlyMap<string, string> = new Map()): string[] {
	const words = query.toLowerCase().split(/\s+/).filter(Boolean);
	if (!words.length) return [...options];
	const text = (option: string) => `${option} ${names.get(option) ?? ""}`.toLowerCase();
	const exact = options.filter((option) => words.every((word) => text(option).includes(word)));
	if (exact.length) {
		// A query that begins a route ("deepseek") lists that provider's own models first.
		const typed = query.trim().toLowerCase();
		const own = exact.filter((option) => option.toLowerCase().startsWith(typed));
		return [...own, ...exact.filter((option) => !own.includes(option))];
	}
	return fuzzyFilter([...options], query, text);
}

/** The model picker: type to narrow the list, arrows to move, Enter to choose. */
function pickModel(ctx: ExtensionCommandContext, title: string, options: string[], current: string, names: ReadonlyMap<string, string>, decision = false): Promise<string | undefined> {
	return ctx.ui.custom<string | undefined>((tui, theme, _keys, done) => {
		const box = new Container();
		const input = new Input();
		const listArea = new Container();
		const summary = new Container();
		let list: SelectList | undefined;
		let query = "";
		input.focused = true;
		const fill = () => {
			listArea.clear();
			const shown = filterModelOptions(options, query, names);
			summary.clear();
			summary.addChild(new Text(theme.fg("muted", `${decision ? "Best value first · " : ""}showing ${shown.length} of ${options.length}`), 1, 0));
			if (!shown.length) {
				list = undefined;
				listArea.addChild(new Text(theme.fg("muted", "  No model matches."), 0, 0));
				return;
			}
			list = new SelectList(
				shown.map((option) => ({ value: option, label: option, description: [names.get(option), option === current ? "current" : undefined].filter(Boolean).join(" · ") || undefined })),
				12,
				getSelectListTheme(),
			);
			const at = query ? 0 : shown.indexOf(current);
			if (at > 0) list.setSelectedIndex(at);
			list.onSelect = (item) => done(item.value);
			list.onCancel = () => done(undefined);
			listArea.addChild(list);
		};
		box.addChild(new DynamicBorder());
		box.addChild(new Text(theme.fg("accent", theme.bold(title)), 1, 0));
		box.addChild(summary);
		box.addChild(new Spacer(1));
		box.addChild(input);
		box.addChild(new Spacer(1));
		box.addChild(listArea);
		box.addChild(new Spacer(1));
		box.addChild(new Text(rawKeyHint("type", "search") + "  " + rawKeyHint("↑↓", "move") + "  " + rawKeyHint("enter", "choose") + "  " + rawKeyHint("esc", "back"), 1, 0));
		box.addChild(new DynamicBorder());
		fill();
		return {
			render: (width: number) => box.render(width),
			invalidate: () => box.invalidate(),
			handleInput(data: string) {
				const keys = getKeybindings();
				if (keys.matches(data, "tui.select.cancel")) return done(undefined);
				if (keys.matches(data, "tui.select.up") || keys.matches(data, "tui.select.down") || keys.matches(data, "tui.select.confirm")) {
					list?.handleInput(data);
				} else {
					input.handleInput(data);
					if (input.getValue() !== query) {
						query = input.getValue();
						fill();
					}
				}
				tui.requestRender();
			},
		};
	});
}

/** A run-budget answer: a finite number of 0 or more, or null when it is refused. */
export function parseBudgetValue(text: string): number | null {
	const trimmed = text.trim();
	if (!trimmed) return null;
	const value = Number(trimmed);
	return Number.isFinite(value) && value >= 0 ? value : null;
}

/** The patch a change produces; only the changed key is added, every stored key is kept. */
export function withTeamChange(patch: TeamPatch, change: TeamChange): TeamPatch {
	const next: TeamPatch = { team: { ...patch.team }, run: { ...patch.run } };
	if (patch.team.roles) next.team.roles = { ...patch.team.roles };
	if (patch.team.maxThinking) next.team.maxThinking = { ...patch.team.maxThinking };
	switch (change.row) {
		case "helper":
		case "legwork":
		case "taste":
		case "sublegwork":
		case "advisor":
		case "decision":
		case "decisionSubagent":
		case "decisionSubsubagent":
		case "consultant":
		case "judge":
			next.team[change.row] = String(change.value);
			return next;
		case "helperThinking":
		case "legworkThinking": {
			const role = change.row === "helperThinking" ? "helper" : "legwork";
			next.team.maxThinking = { ...next.team.maxThinking, [role]: String(change.value) };
			return next;
		}
		case "sideCalls":
			next.team.sideCalls = String(change.value) as TeamConfig["team"]["sideCalls"];
			return next;
		case "free":
			next.team.free = String(change.value) as TeamConfig["team"]["free"];
			return next;
		case "paidVendors":
			next.team.paidVendors = String(change.value) as TeamConfig["team"]["paidVendors"];
			return next;
		case "subscriptionPoints":
			next.team.subscriptionPoints = Number(change.value);
			return next;
		case "minutes":
			next.run.softMinutes = Number(change.value);
			return next;
		case "usd":
			next.run.softUsd = Number(change.value);
			return next;
		case "ceiling":
			next.run.hardUsd = Number(change.value);
			return next;
		case "roles": {
			const agent = change.agent;
			const role = String(change.value);
			if (!agent) throw new Error("A role change needs the agent it belongs to.");
			if (!(TEAM_ROLES as readonly string[]).includes(role)) {
				throw new Error(`Unknown role '${role}'; expected ${TEAM_ROLES.join(", ")}.`);
			}
			next.team.roles = { ...next.team.roles, [agent]: role as TeamRole };
			return next;
		}
	}
}

/** The settings path a change writes, for the project-override note. */
export function changePath(change: TeamChange): string {
	switch (change.row) {
		case "minutes":
			return "run.softMinutes";
		case "usd":
			return "run.softUsd";
		case "ceiling":
			return "run.hardUsd";
		case "helperThinking":
			return "team.maxThinking.helper";
		case "legworkThinking":
			return "team.maxThinking.legwork";
		case "roles":
			return `team.roles.${change.agent ?? ""}`;
		default:
			return `team.${change.row}`;
	}
}

/** Whether a patch sets one `team`/`run` path, e.g. "team.maxThinking.helper". */
export function patchSetsPath(patch: TeamPatch, key: string): boolean {
	const [block, field, nested] = key.split(".");
	const value: unknown = block === "run" ? (patch.run as Record<string, unknown>)[field] : (patch.team as Record<string, unknown>)[field];
	if (value === undefined) return false;
	if (nested === undefined) return true;
	return typeof value === "object" && value !== null && nested in (value as Record<string, unknown>);
}

async function chooseChange(
	ctx: ExtensionCommandContext,
	row: TeamRow,
	config: TeamConfig,
	models: readonly ModelEntry[],
	selectors: readonly TierOption[] = [],
): Promise<TeamChange | undefined> {
	switch (row.id) {
		case "decision":
		case "decisionSubagent":
		case "decisionSubsubagent": {
			const current = config.team[row.id];
			const catalog = await loadLiveDecisionModelOptions({ paidVendors: config.team.paidVendors, registry: ctx.modelRegistry });
			const inherited = row.id === "decisionSubagent" ? "Same as main decision" : row.id === "decisionSubsubagent" ? "Same as subagent decision" : undefined;
			const entries = [...(inherited ? [{ value: "inherit", label: inherited, description: "" }] : []), ...catalog.map(option => ({ ...option, label: option.value.startsWith("openrouter/") ? `${option.label} (${option.value})` : option.label }))];
			const options = entries.map(entry => entry.label);
			const names = new Map(entries.map(entry => [entry.label, [entry.description, "badge" in entry ? entry.badge : undefined, "pricePerM" in entry && entry.pricePerM === 0 ? "Free" : undefined, "category" in entry && entry.category === "recommended" && entry.pricePerM !== 0 ? "Top value" : undefined].filter(Boolean).join(" · ")]));
			const shownCurrent = entries.find(entry => entry.value === current)?.label ?? "";
			const picked = ctx.mode === "rpc" || typeof ctx.ui.custom !== "function"
				? await ctx.ui.select(row.label, options)
				: await pickModel(ctx, row.label, options, shownCurrent, names, true);
			const entry = entries.find(item => item.label === picked);
			return entry ? { row: row.id, value: entry.value } : undefined;
		}
		case "helper":
		case "legwork":
		case "taste":
		case "sublegwork":
		case "advisor":
		case "consultant":
		case "judge": {
			const current = config.team[row.id];
			const options = modelChoices(row.id, current, models.map((model) => model.route), selectors.map((selector) => selector.setting));
			const names = new Map(models.filter((model) => model.name && model.name !== model.route).map((model) => [model.route, model.name as string]));
			for (const selector of selectors) names.set(selector.setting, selector.label);
			// RPC clients (the desktop app) draw their own pickers and only answer plain selects.
			const shownCurrent = current === "inherit" || current === "off" ? options[0] : current;
			const picked =
				ctx.mode === "rpc" || typeof ctx.ui.custom !== "function"
					? await ctx.ui.select(row.label, options)
					: await pickModel(ctx, row.label, options, shownCurrent, names);
			if (!picked || !options.includes(picked)) return undefined;
			return { row: row.id, value: modelChoiceValue(picked) };
		}
		case "helperThinking":
		case "legworkThinking": {
			const picked = await ctx.ui.select(row.label, [...THINKING_LEVELS]);
			if (!picked || !(THINKING_LEVELS as readonly string[]).includes(picked)) return undefined;
			return { row: row.id, value: picked };
		}
		case "sideCalls": {
			const picked = await ctx.ui.select(row.label, [...SIDE_CALL_PLACES]);
			if (!picked || !(SIDE_CALL_PLACES as readonly string[]).includes(picked)) return undefined;
			return { row: row.id, value: picked };
		}
		case "free": {
			const picked = await ctx.ui.select(row.label, [...FREE_SETTINGS]);
			if (!picked || !(FREE_SETTINGS as readonly string[]).includes(picked)) return undefined;
			return { row: row.id, value: picked };
		}
		case "paidVendors": {
			const picked = await ctx.ui.select(row.label, [...PAID_VENDOR_SETTINGS]);
			if (!picked || !(PAID_VENDOR_SETTINGS as readonly string[]).includes(picked)) return undefined;
			return { row: row.id, value: picked };
		}
		case "minutes":
		case "usd":
		case "ceiling":
		case "subscriptionPoints": {
			const hint =
				row.id === "minutes" ? "minutes, 0 switches the limit off" : row.id === "usd" || row.id === "ceiling" ? "dollars, 0 switches the limit off" : "percentage points of the weekly quota, 0 never falls back";
			const answer = await ctx.ui.input(row.label, hint);
			if (answer === undefined) return undefined;
			const value = parseBudgetValue(answer);
			if (value === null) {
				ctx.ui.notify(`${row.label} must be a number of 0 or more; nothing was changed.`, "error");
				return undefined;
			}
			return { row: row.id, value };
		}
		case "roles": {
			const agents = effectiveRoles(config.team.roles);
			const options = agents.map(([agent, role]) => `${agent}: ${role}`);
			const picked = await ctx.ui.select(row.label, options);
			const agent = agents.find(([name, role]) => `${name}: ${role}` === picked)?.[0];
			if (!agent) return undefined;
			const role = await ctx.ui.select(`Role for ${agent}`, [...TEAM_ROLES]);
			if (!role || !(TEAM_ROLES as readonly string[]).includes(role)) return undefined;
			return { row: row.id, value: role, agent };
		}
	}
}

/** The note the project file earns when it sets the key just changed. */
function projectOverrideNote(cwd: string, change: TeamChange): string | undefined {
	const file = getProjectAgentSettingsPath(cwd);
	if (!file) return undefined;
	let patch: TeamPatch;
	try {
		patch = readTeamPatch(file);
	} catch {
		return undefined;
	}
	const path = changePath(change);
	if (!patchSetsPath(patch, path)) return undefined;
	return `Project settings also set ${path} here, which overrides the global file for this project.`;
}

async function writeChange(ctx: ExtensionCommandContext, change: TeamChange): Promise<void> {
	const globalFile = getUserAgentSettingsPath();
	const next = withTeamChange(readTeamPatch(globalFile), change);
	const settings = SettingsManager.create(ctx.cwd, getAgentDir());
	// What failed while loading (a broken project file, say) is not this write's failure.
	settings.drainErrors();
	settings.setTeamSettings(next.team, next.run);
	await settings.flush();
	if (settings.drainErrors().length) throw new Error(`Could not save the team settings to '${globalFile}'.`);
}

async function openPicker(ctx: ExtensionCommandContext): Promise<void> {
	for (;;) {
		let config: TeamConfig;
		try {
			config = loadTeamConfig(ctx.cwd);
		} catch (error) {
			ctx.ui.notify(errorText(error), "error");
			return;
		}
		const rows = teamRows(config, freeSummary(config.team.free));
		const rowTexts = rows.map((row) => `${row.label} — ${row.value}`);
		const done = "Done";
		const picked = await ctx.ui.select("Team", [...rowTexts, done]);
		if (!picked || picked === done) return;
		const row = rows[rowTexts.indexOf(picked)];
		if (!row) return;
		// A route the request guard would refuse is not offered while paid vendors are blocked.
		const available = (ctx.modelRegistry?.getAvailable() ?? []).filter((model) => config.team.paidVendors === "allow" || !paidRouteRefusal(model, ctx.modelRegistry));
		const models: ModelEntry[] = available.map((model) => ({ route: `${model.provider}/${model.id}`, name: model.name }));
		const selectors = tierOptions(available);
		const change = await chooseChange(ctx, row, config, models, selectors);
		if (!change) continue;
		try {
			await writeChange(ctx, change);
		} catch (error) {
			ctx.ui.notify(errorText(error), "error");
			continue;
		}
		const lines = ["Change saved; it applies to children launched from now on."];
		if (change.row === "advisor") lines.push("The advisor tool is added at your next message if it is missing; turning the advisor off makes its calls refuse.");
		const note = projectOverrideNote(ctx.cwd, change);
		if (note) lines.push(note);
		ctx.ui.notify(lines.join(" "), "info");
	}
}

/** Whether `team.paidVendors` lets requests to paid Claude, GPT and Gemini through; an unreadable setting blocks. */
function paidVendorsAllowed(cwd: string): boolean {
	try {
		return loadTeamConfig(cwd).team.paidVendors === "allow";
	} catch {
		return false;
	}
}

/**
 * Stops a request to a route the vendor policy refuses before it is sent. Both request
 * hooks (the main loop, continuations and children; compaction and other auxiliary
 * calls) end here, so a side call or a child cannot reach a paid vendor either.
 */
function guardPaidVendors(model: PolicyModel | undefined, ctx: { cwd: string; modelRegistry?: { isUsingOAuth?(model: PolicyModel): boolean } }): void {
	if (!model) return;
	const reason = paidRouteRefusal(model, ctx.modelRegistry);
	if (!reason || paidVendorsAllowed(ctx.cwd)) return;
	// The same denial code the provider gate uses: the hook runner re-throws it, so the request is never sent.
	throw Object.assign(new Error(`Blocked: ${model.provider}/${model.id} ${reason}. Set team.paidVendors to allow in /team to permit it.`), { code: "PI_AUTONOMOUS_REQUEST_DENIED" });
}

export default function teamCommand(pi: ExtensionAPI) {
	pi.on("before_provider_request", (event, ctx) => {
		guardPaidVendors(event.model ?? ctx.model, ctx);
		return undefined;
	});
	pi.on("before_auxiliary_provider_request", (event, ctx) => {
		guardPaidVendors(event.model, ctx);
	});
	pi.registerCommand("decision", {
		description: "Select a confirmed typed decision model for an advisory tier",
		async handler(_args, ctx) {
			if (!ctx.hasUI) { ctx.ui.notify("The decision model picker requires an interactive session.", "warning"); return; }
			try { loadTeamConfig(ctx.cwd); } catch (error) { ctx.ui.notify(errorText(error), "error"); return; }
			const models = await loadAvailableTypedDecisionModels();
			if (!models.length) {
				ctx.ui.notify("Typed decision model selection is unavailable: no supported models could be confirmed in the public catalog. Existing settings were not changed.", "warning");
				return;
			}
			const tiers = ["Main", "Subagent", "Sub-subagent"] as const;
			const tier = await ctx.ui.select("Decision model tier", [...tiers]);
			const index = tiers.findIndex(item => item === tier);
			if (index < 0) return;
			const row = (["decision", "decisionSubagent", "decisionSubsubagent"] as const)[index];
			const entries = [...models.map(model => ({ label: model.value === "jev" ? `Jev family (preferred ${model.id}; version fallback)` : model.id, value: model.value })),
				...(index ? [{ label: "Inherit", value: "inherit" }] : []), { label: "Off", value: "off" }];
			const picked = await ctx.ui.select("Typed decision model", entries.map(entry => entry.label));
			const entry = entries.find(item => item.label === picked);
			if (!entry) return;
			const change: TeamChange = { row, value: entry.value };
			try { await writeChange(ctx, change); }
			catch (error) { ctx.ui.notify(errorText(error), "error"); return; }
			const note = projectOverrideNote(ctx.cwd, change);
			ctx.ui.notify(["Decision route saved.", note].filter(Boolean).join(" "), "info");
		},
	});
	pi.registerCommand("team", {
		description: "Which model takes each kind of delegated work, the soft budget of one run, and whether paid Claude, GPT and Gemini are blocked",
		argumentHint: "[show]",
		async handler(args, ctx) {
			const verb = args.trim().toLowerCase();
			if (verb && verb !== "show") {
				ctx.ui.notify(USAGE, "warning");
				return;
			}
			let config: TeamConfig;
			try {
				config = loadTeamConfig(ctx.cwd);
			} catch (error) {
				ctx.ui.notify(errorText(error), "error");
				return;
			}
			if (verb === "show" || !ctx.hasUI) {
				ctx.ui.notify(showText(config, freeSummary(config.team.free)), "info");
				return;
			}
			await openPicker(ctx);
		},
	});
}
