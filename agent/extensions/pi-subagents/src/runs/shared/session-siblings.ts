/**
 * What a child knows about the others at work in its session. Two readers of
 * the same memory of launches: the refusal of an identical launch while its
 * twin still runs, and the "Also at work in this session" block of a child's
 * brief.
 *
 * A launch is remembered by its run id and counts as running while the job
 * tracker still lists that run as alive; nothing here has to hear when a run
 * ends.
 */
import { SIBLINGS_HEAD } from "../../../../lib/requirement-ledger.ts";
import type { SubagentState } from "../../shared/types.ts";
import { TASK_CONTEXT_MARK } from "./common-task.ts";

/** A native child a call names: `key` is set only when it has a task of its own. */
export interface LaunchedChild {
	agent: string;
	label: string;
	key?: string;
}

/** A general sub-agent of a launched run: its place among the run's children and what it was asked. */
interface GeneralSlot {
	index: number;
	label: string;
}

interface Memory {
	launches: Map<string, { startedAt: number; children: LaunchedChild[] }>;
	/** Runs holding general sub-agent slots; a slot lasts as long as its child is at work. */
	general: Map<string, { startedAt: number; slots: GeneralSlot[] }>;
	/** General children of calls still being launched or running in the foreground; released when the call returns. */
	held: Set<GeneralSlot[]>;
	/** Key of a call refused once, with the run it was refused for; the same call sent again runs. */
	refused: Map<string, string>;
}

type Item = Record<string, unknown>;
type SessionState = Pick<SubagentState, "asyncJobs">;

/** A run counts while the tracker still lists it as at work; paused and stopped runs are finished there. */
const ALIVE = new Set(["queued", "running"]);
/** A child of a live run is at work until its own step has ended. */
const STEP_AT_WORK = new Set(["pending", "running"]);
const MAX_LINES = 4;
const LABEL_CHARS = 100;
/** Where the child's own task starts after a `commonTask` expansion. */
const CHILD_TASK_MARK = "\n\nChild task:\n";
/** Starts the sibling block appended to a brief. */
const SIBLINGS_MARK = `\n\n${SIBLINGS_HEAD}`;
const memories = new WeakMap<object, Memory>();

const flat = (text: string): string => text.replace(/\s+/g, " ").trim();

function memoryOf(state: SessionState): Memory {
	let memory = memories.get(state);
	if (!memory) memories.set(state, (memory = { launches: new Map(), general: new Map(), held: new Set(), refused: new Map() }));
	return memory;
}

/** Visit every native child of a call in launch order (single, `tasks`, `chain` steps and their parallel members); `edit` may return a replacement. */
export function mapChildren<T extends object>(params: T, edit: (item: Item, index: number) => Item): T {
	const call = params as Item;
	let index = 0;
	const one = (value: unknown): unknown => (value && typeof value === "object" && !Array.isArray(value) ? edit(value as Item, index++) : value);
	const step = (value: unknown): unknown => {
		if (!value || typeof value !== "object" || Array.isArray(value)) return value;
		const record = value as Item;
		if (Array.isArray(record.parallel)) return { ...record, parallel: record.parallel.map(one) };
		if (record.parallel && typeof record.parallel === "object") return { ...record, parallel: one(record.parallel) };
		return one(record);
	};
	if (Array.isArray(call.tasks)) return { ...params, tasks: call.tasks.map(one) };
	if (Array.isArray(call.chain)) return { ...params, chain: call.chain.map(step) };
	return typeof call.agent === "string" ? (one(call) as T) : params;
}

/** The children a call names, in launch order. */
export function launchChildren(params: object): LaunchedChild[] {
	const children: LaunchedChild[] = [];
	mapChildren(params, (item, index) => {
		const task = typeof item.task === "string" ? item.task : "";
		const mark = task.lastIndexOf(CHILD_TASK_MARK);
		children[index] = {
			agent: String(item.agent ?? ""),
			label: flat(mark >= 0 ? task.slice(mark + CHILD_TASK_MARK.length) : task).slice(0, LABEL_CHARS),
			...(flat(task) ? { key: `${item.agent}\n${flat(task)}` } : {}),
		};
		return item;
	});
	return children;
}

/** Remember a launched run's children for as long as its job is alive. */
export function rememberLaunch(state: SessionState, runId: string, children: LaunchedChild[]): void {
	if (children.length) memoryOf(state).launches.set(runId, { startedAt: Date.now(), children });
}

function running(state: SessionState): { id: string; startedAt: number; child: LaunchedChild }[] {
	const { launches } = memoryOf(state);
	const alive: { id: string; startedAt: number; child: LaunchedChild }[] = [];
	for (const [id, launch] of launches) {
		const job = state.asyncJobs.get(id);
		if (!job || !ALIVE.has(job.status)) {
			launches.delete(id);
			continue;
		}
		launch.children.forEach((child, index) => {
			const step = job.steps?.[index];
			if (!step || step.agent !== child.agent || STEP_AT_WORK.has(step.status)) alive.push({ id, startedAt: launch.startedAt, child });
		});
	}
	return alive;
}

/** At most this many general sub-agents (the model's own sub-agents, on its own model) run at once in a session. */
export const GENERAL_CHILD_LIMIT = 2;

type ChildPicker = (item: Item) => boolean;

/**
 * How many of a call's general children run at the same time: a `tasks` batch and a
 * parallel group run together, chain steps one after another. A dynamic parallel step
 * has no count to read before it runs, so it is unbounded.
 */
export function generalPeak(params: object, isGeneral: ChildPicker): number {
	const call = params as Item;
	const object = (value: unknown): value is Item => !!value && typeof value === "object" && !Array.isArray(value);
	const together = (items: unknown[]): number => items.filter((item) => object(item) && isGeneral(item)).length;
	if (Array.isArray(call.tasks)) return together(call.tasks);
	if (Array.isArray(call.chain)) {
		return Math.max(0, ...call.chain.map((step) => {
			if (!object(step)) return 0;
			if (Array.isArray(step.parallel)) return together(step.parallel);
			if (object(step.parallel)) return isGeneral(step.parallel) ? Number.POSITIVE_INFINITY : 0;
			return isGeneral(step) ? 1 : 0;
		}));
	}
	return isGeneral(call) ? 1 : 0;
}

/** The indexes (launch order, as `mapChildren` counts) of a call's children that are general. */
export function generalSlots(params: object, isGeneral: ChildPicker): GeneralSlot[] {
	const slots: GeneralSlot[] = [];
	mapChildren(params, (item, index) => {
		if (isGeneral(item)) {
			const task = typeof item.task === "string" ? item.task : "";
			const mark = task.lastIndexOf(CHILD_TASK_MARK);
			slots.push({ index, label: flat(mark >= 0 ? task.slice(mark + CHILD_TASK_MARK.length) : task).slice(0, LABEL_CHARS) });
		}
		return item;
	});
	return slots;
}

/** Hold general sub-agent slots for a started run until its children finish. */
export function rememberGeneral(state: SessionState, runId: string, slots: GeneralSlot[]): void {
	if (slots.length) memoryOf(state).general.set(runId, { startedAt: Date.now(), slots });
}

/** Hold slots for a call's general children until it returns (a foreground child runs inside its call). Only as many as run at once (the call's peak) are held: a chain's sequential steps share one. Returns the release. */
export function holdGeneral(state: SessionState, slots: GeneralSlot[], peak: number): () => void {
	const mine = slots.slice(0, peak);
	if (!mine.length) return () => {};
	const { held } = memoryOf(state);
	held.add(mine);
	return () => { held.delete(mine); };
}

function runningGeneral(state: SessionState): { id: string; label: string }[] {
	const { general, held } = memoryOf(state);
	const alive: { id: string; label: string }[] = [];
	for (const slots of held) for (const slot of slots) alive.push({ id: "this-session", label: slot.label });
	for (const [id, held] of general) {
		const job = state.asyncJobs.get(id);
		if (!job || !ALIVE.has(job.status)) {
			general.delete(id);
			continue;
		}
		for (const slot of held.slots) {
			const step = job.steps?.[slot.index];
			if (!step || STEP_AT_WORK.has(step.status)) alive.push({ id, label: slot.label });
		}
	}
	return alive;
}

/**
 * The refusal for a call that would leave more than GENERAL_CHILD_LIMIT general
 * sub-agents at work in this session, naming the ones running, or undefined.
 * Background runs count while their job is at work, foreground and launching calls while held.
 */
export function refuseOverGeneralLimit(state: SessionState, peak: number): string | undefined {
	if (peak === 0) return undefined;
	const alive = runningGeneral(state);
	if (peak <= GENERAL_CHILD_LIMIT - alive.length) return undefined;
	const rule = `At most ${GENERAL_CHILD_LIMIT} general sub-agents run at once in a session.`;
	if (peak > GENERAL_CHILD_LIMIT) return `${rule} This call would run ${Number.isFinite(peak) ? peak : "an open number of them"} together; send at most ${GENERAL_CHILD_LIMIT}, or use role:"legwork" for searches and reads.`;
	const named = alive.map(({ id, label }) => `${id === "this-session" ? "foreground" : id.slice(0, 8)}${label ? ` (${label})` : ""}`).join(", ");
	return `${rule} ${alive.length} running now: ${named}. Their reports arrive on their own; launch this one after one finishes, stop one with subagent({action:"stop", id}), or do the work yourself.`;
}

/**
 * The refusal for a launch whose agent and task match a child that is still
 * running, or undefined. A match is refused once; the same call sent again runs.
 */
export function refuseTwinLaunch(state: SessionState, children: LaunchedChild[]): string | undefined {
	const { refused } = memoryOf(state);
	const alive = running(state);
	for (const [key, id] of refused) {
		if (!alive.some((other) => other.id === id && other.child.key === key)) refused.delete(key);
	}
	const twins = children.flatMap((child) => {
		const twin = child.key ? alive.find((other) => other.child.key === child.key) : undefined;
		return twin ? [{ key: child.key as string, twin }] : [];
	});
	const fresh = twins.filter(({ key, twin }) => refused.get(key) !== twin.id);
	for (const { key, twin } of twins) {
		if (fresh.length) refused.set(key, twin.id);
		else refused.delete(key);
	}
	if (!fresh.length) return undefined;
	const { id, startedAt } = fresh[0].twin;
	const minutes = Math.max(1, Math.ceil((Date.now() - startedAt) / 60_000));
	return `already running as ${id} since ${minutes} min; its report will arrive; send the call again to run a second one`;
}

/** What the caller wrote in a child's brief, without the blocks the harness appended after it. */
export function ownBrief(brief: string): string {
	const cuts = [TASK_CONTEXT_MARK, SIBLINGS_MARK].map((mark) => brief.indexOf(mark)).filter((at) => at >= 0);
	return cuts.length ? brief.slice(0, Math.min(...cuts)) : brief;
}

/**
 * Add to each child's brief the block naming the others at work: the other
 * children of the same `tasks` batch, then the children still running from
 * earlier calls, at most four lines.
 */
export function withSiblingBlocks<T extends object>(state: SessionState, params: T, children: LaunchedChild[]): T {
	const batch = Array.isArray((params as Item).tasks);
	const earlier = running(state).map(({ child }) => child);
	return mapChildren(params, (item, index) => {
		if (typeof item.task !== "string" || !item.task.trim()) return item;
		const others = [...(batch ? children.filter((_, other) => other !== index) : []), ...earlier].filter((child) => child.label);
		if (!others.length) return item;
		// Copies of one task (`count`) are one line, not four identical ones.
		const copies = new Map<string, number>();
		for (const child of others) copies.set(`${child.agent}: ${child.label}`, (copies.get(`${child.agent}: ${child.label}`) ?? 0) + 1);
		const lines = [...copies].slice(0, MAX_LINES).map(([line, count]) => `- ${line}${count > 1 ? ` (${count} copies)` : ""}`);
		return { ...item, task: `${item.task}${SIBLINGS_MARK}${lines.join("\n")}` };
	});
}
