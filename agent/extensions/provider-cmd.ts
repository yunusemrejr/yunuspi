/**
 * /provider — select a serving provider (sub-provider) for an OpenRouter
 * model and persist the choice into models.json `modelOverrides`, affecting
 * real request routing (params.provider = compat.openRouterRouting is the
 * native wire path).
 *
 * WHY: OpenRouter serves most models from multiple providers with different
 * price/latency/throughput. The pin is persisted at the provider level so
 * any future extension recomposition still applies it last (modelOverrides
 * is the topmost layer in provider-composer).
 *
 * Subcommands (model arg optional — defaults to the currently selected
 * model):
 *   (bare)                 endpoints of the selected model -> interactive pin
 *   list [model]           all pins, or endpoints table for one model
 *   status                 current pins for every model
 *   order [model] <tag...> soft pin: preferred order, fallbacks allowed
 *   only [model] <tag...>  hard pin: no other provider may serve
 *   sort [model] <key>     pick best endpoint by price|throughput|uptime|latency
 *   clear <model>          remove the pin for a model (arg or selected)
 *   reset                  remove every pin
 *   json [model] <json>    raw compat.openRouterRouting value
 *
 * /provider is only meaningful for OpenRouter models: the pin is persisted
 * at providers.openrouter.modelOverrides and maps to the request-level
 * `provider` param. With no model selected the commands tell you to pick
 * one first (/model <id>).
 *
 * Wire: GET /api/v1/models/{id}/endpoints is public and lists every serving
 * provider with status/pricing/latency/throughput. `only`/`order` use exact
 * endpoint `tag` values (e.g. "z-ai/fp8", "cloudflare").
 */

import { fetchEndpoints, endpointMetric, type Endpoint } from "./pi-subagents/src/runs/shared/openrouter-endpoints.ts";
import type {
	AutocompleteItem,
	ExtensionAPI,
	ExtensionCommandContext,
} from "@yunuspi/coding-agent";
import { SettingsManager } from "@yunuspi/coding-agent";
import {
	buildChoiceEntries,
	providersFor,
	routeRefusal,
	upstreamOfRouting,
	validateProviderChoice,
	validateUpstreamChoice,
	writeUpstreamPin,
} from "@yunuspi/coding-agent/model-preferences";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { agentDir } from "./lib/basics.ts";
import { writeJsonAtomicDurable } from "./lib/durable-fs.ts";

const AGENT_DIR: string = agentDir();
const MODELS_JSON = join(AGENT_DIR, "models.json");


const SUBCOMMANDS = [
	"list",
	"status",
	"order",
	"only",
	"sort",
	"clear",
	"reset",
	"json",
	"providers",
	"use",
	"upstream",
	"saved",
] as const;
type Subcommand = (typeof SUBCOMMANDS)[number] | undefined;


interface ModelsJson {
	providers?: Record<
		string,
		{
			modelOverrides?: Record<
				string,
				{ compat?: { openRouterRouting?: Record<string, unknown> } }
			>;
		}
	>;
}

// ── models.json access ────────────────────────────────────────────────

function readModelsJson(): ModelsJson {
	try {
		const value = JSON.parse(readFileSync(MODELS_JSON, "utf-8"));
		if (!value || typeof value !== "object" || Array.isArray(value))
			throw new Error("Invalid config object");
		return value as ModelsJson;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
		throw new Error("Cannot read models.json; configuration was not changed", {
			cause: error,
		});
	}
}

function writeModelsJson(json: ModelsJson): void {
	writeJsonAtomicDurable(MODELS_JSON, json, { mode: 0o600, dirMode: 0o700, trailingNewline: false });
}

function pinFor(
	json: ModelsJson,
	modelId: string,
): Record<string, unknown> | undefined {
	return json.providers?.openrouter?.modelOverrides?.[modelId]?.compat
		?.openRouterRouting;
}

function setPin(
	json: ModelsJson,
	modelId: string,
	routing: Record<string, unknown>,
): void {
	const providers = (json.providers ??= {});
	const openrouter = (providers.openrouter ??= {});
	const overrides = openrouter.modelOverrides ?? {};
	const override = Object.hasOwn(overrides, modelId)
		? overrides[modelId]
		: undefined;
	openrouter.modelOverrides = {
		...overrides,
		[modelId]: {
			...override,
			compat: { ...override?.compat, openRouterRouting: routing },
		},
	};
}

function removePin(json: ModelsJson, modelId: string | undefined): number {
	const overrides = json.providers?.openrouter?.modelOverrides;
	if (!overrides) return 0;
	let removed = 0;
	for (const key of modelId === undefined ? Object.keys(overrides) : [modelId]) {
		if (!Object.hasOwn(overrides, key)) continue;
		const override = overrides[key];
		if (!override?.compat || !Object.hasOwn(override.compat, "openRouterRouting"))
			continue;
		delete override.compat.openRouterRouting;
		if (Object.keys(override.compat).length === 0) delete override.compat;
		if (Object.keys(override).length === 0) delete overrides[key];
		removed++;
	}
	if (removed && Object.keys(overrides).length === 0) {
		const provider = json.providers!.openrouter!;
		delete provider.modelOverrides;
		// Retain connection settings and unrelated overrides; only remove the
		// container this command emptied while clearing its last routing pin.
		if (Object.keys(provider).length === 0) delete json.providers!.openrouter;
		if (Object.keys(json.providers!).length === 0) delete json.providers;
	}
	return removed;
}

/** Recompute the composed registry after pins changed. */
/**
 * Split command tokens into (model?, rest): the first token is treated as a
 * model only when it actually matches one, so `order Z.AI` with a selected
 * model parses Z.AI as a tag, while `order z-ai/glm-5.3-flash Z.AI` targets
 * the model explicitly.
 */
function splitModelArg(
	ctx: ExtensionCommandContext,
	tokens: string[],
): { modelQuery: string | undefined; rest: string[] } {
	if (tokens.length === 0) return { modelQuery: undefined, rest: [] };
	const first = tokens[0];
	if (first !== undefined && findModel(ctx, first)) {
		return { modelQuery: first, rest: tokens.slice(1) };
	}
	return { modelQuery: undefined, rest: tokens };
}

async function refreshRegistry(ctx: ExtensionCommandContext): Promise<void> {
	try {
		await ctx.modelRegistry.refresh({
			allowNetwork: false,
			providers: ["openrouter"],
		});
	} catch {
		// refresh failure must not hide the stored pin; the next natural
		// refresh/startup will pick it up.
	}
}

// ── Model / endpoint discovery ─────────────────────────────────────────

function findModel(ctx: ExtensionCommandContext, query: string) {
	const q = query.toLowerCase();
	const models = ctx.modelRegistry
		.getAll()
		.filter((m) => m.provider === "openrouter");
	const exact = models.find((m) => m.id.toLowerCase() === q);
	if (exact) return exact;
	const suffixes = models.filter((m) => m.id.toLowerCase().endsWith("/" + q));
	return suffixes.length === 1 ? suffixes[0] : undefined;
}

/**
 * Resolve the target model: explicit query wins, otherwise the session's
 * selected model. /provider only makes sense for OpenRouter models, so
 * anything else is rejected with guidance.
 */
function resolveModel(
	ctx: ExtensionCommandContext,
	modelQuery: string | undefined,
) {
	const model =
		modelQuery && modelQuery.trim() ? findModel(ctx, modelQuery) : ctx.model;
	if (!model) {
		ctx.ui.notify(
			modelQuery && modelQuery.trim()
				? `/provider: no model matching "${modelQuery}"`
				: "/provider: no model selected — pick one with /model <id>, or pass a model id",
			"warning",
		);
		return undefined;
	}
	if (model.provider !== "openrouter") {
		ctx.ui.notify(
			`/provider: only applies to OpenRouter models — ${model.provider}/${model.id} is not served by OpenRouter`,
			"warning",
		);
		return undefined;
	}
	return model;
}

async function fetchEndpointsOrWarn(
	ctx: ExtensionCommandContext,
	model: NonNullable<ReturnType<typeof resolveModel>>,
): Promise<Endpoint[] | undefined> {
	let eps: Endpoint[];
	try {
		// The key only adds speed figures: without one the listing still answers.
		const key = await ctx.modelRegistry?.getApiKeyForProvider?.("openrouter")?.catch(() => undefined);
		eps = await fetchEndpoints(model.id, undefined, key);
	} catch {
		ctx.ui.notify("/provider: could not fetch OpenRouter endpoints.", "error");
		return undefined;
	}
	if (eps.length === 0) {
		ctx.ui.notify(`/provider: no active endpoints for ${model.id}`, "warning");
		return undefined;
	}
	return eps;
}



function perMillion(v: unknown): number {
	if (
		(typeof v !== "string" && typeof v !== "number") ||
		String(v).trim() === ""
	)
		return Infinity;
	const n = Number(v) * 1_000_000;
	return Number.isFinite(n) && n >= 0 ? n : Infinity;
}

function endpointCost(e: Endpoint): number {
	return perMillion(e.pricing?.prompt) + perMillion(e.pricing?.completion);
}

function endpointLine(e: Endpoint): string {
	const latency = endpointMetric(e.latency_last_30m);
	const tps = endpointMetric(e.throughput_last_30m);
	const up = e.uptime_last_30m ?? e.uptime_month;
	const speed = [tps === undefined ? undefined : `${Math.round(tps)} tok/s`, latency === undefined ? undefined : `${(latency / 1000).toFixed(1)} s to first token`].filter(Boolean);
	return [
		e.tag,
		e.provider_name ?? "?",
		`$${priceText(e.pricing?.prompt)}/${priceText(e.pricing?.completion)}/M`,
		`ctx ${e.context_length ?? "?"}`,
		...(speed.length ? speed : ["speed not reported"]),
		up === undefined ? "-" : `up ${up}%`,
		e.supports_tool_choice === false ? "no-tools" : "tools",
	].join(" · ");
}

function priceText(value: string | undefined): string {
	const price = perMillion(value);
	return Number.isFinite(price) ? price.toFixed(3) : "?";
}

function uptimeOf(e: Endpoint): number {
	return e.uptime_last_30m ?? e.uptime_month ?? 0;
}

function sortEndpoints(eps: Endpoint[], key: string): Endpoint[] {
	const sorted = [...eps];
	if (key === "price" || key === "cheapest") {
		sorted.sort((a, b) => endpointCost(a) - endpointCost(b));
	} else if (key === "throughput" || key === "tps") {
		sorted.sort(
			(a, b) => (endpointMetric(b.throughput_last_30m) ?? 0) - (endpointMetric(a.throughput_last_30m) ?? 0),
		);
	} else if (key === "uptime") {
		sorted.sort((a, b) => uptimeOf(b) - uptimeOf(a));
	} else {
		sorted.sort(
			(a, b) =>
				(endpointMetric(a.latency_last_30m) ?? Infinity) - (endpointMetric(b.latency_last_30m) ?? Infinity),
		);
	}
	return sorted;
}

// ── Persisted pin writing ─────────────────────────────────────────────

/** Routing never sends a model to a route the policy refuses; clearing is not routing and stays allowed. */
function refusedRouting(ctx: ExtensionCommandContext, modelId: string): boolean {
	const refusal = routeRefusal("openrouter", modelId);
	if (refusal === undefined) return false;
	ctx.ui.notify(
		`/provider: OpenRouter refused for "${modelId}": ${refusal}. Nothing was changed.`,
		"warning",
	);
	return true;
}

async function writeRouting(modelId: string, routing: Record<string, unknown> | undefined): Promise<void> {
	const upstream = routing && Object.keys(routing).length === 2 ? upstreamOfRouting(routing) : undefined;
	let first = true;
	await writeUpstreamPin({
		modelId, upstream: upstream ?? null, readModelsJson, settings: routingSettings(),
		writeModelsJson: (json: ModelsJson) => {
			if (first) {
				first = false;
				if (routing) setPin(json, modelId, routing);
				else removePin(json, modelId);
			}
			writeModelsJson(json);
		},
	});
}

async function applyPin(
	ctx: ExtensionCommandContext,
	modelId: string,
	routing: Record<string, unknown>,
): Promise<void> {
	if (refusedRouting(ctx, modelId)) return;
	await writeRouting(modelId, routing);
	ctx.ui.notify(`/provider: ${modelId} → ${JSON.stringify(routing)}`, "info");
	await refreshRegistry(ctx);
}

function describePin(pin: Record<string, unknown> | undefined): string {
	if (!pin) return "(native routing — no pin)";
	if (
		["only", "order", "ignore"].some(
			(key) => Object.hasOwn(pin, key) && !endpointTags(pin[key]),
		) ||
		(Object.hasOwn(pin, "allow_fallbacks") &&
			typeof pin.allow_fallbacks !== "boolean")
	)
		return JSON.stringify(pin);
	const p = pin as {
		order?: string[];
		only?: string[];
		allow_fallbacks?: boolean;
	};
	const parts: string[] = [];
	if (endpointTags(p.only)) parts.push(`ONLY ${p.only.join(", ")}`);
	if (endpointTags(p.order)) parts.push(`order ${p.order.join(" → ")}`);
	if (p.allow_fallbacks) parts.push("fallbacks allowed");
	return parts.length > 0 ? parts.join(" · ") : JSON.stringify(pin);
}

function endpointTags(value: unknown): value is string[] {
	return (
		Array.isArray(value) &&
		value.every((tag) => typeof tag === "string" && tag.trim().length > 0)
	);
}

// ── Subcommand implementations ────────────────────────────────────────

async function cmdList(
	ctx: ExtensionCommandContext,
	modelQuery: string | undefined,
): Promise<void> {
	if (!modelQuery) {
		const json = readModelsJson();
		const pins = json.providers?.openrouter?.modelOverrides ?? {};
		const models = ctx.modelRegistry.getAll();
		const pinnedIds = Object.keys(pins).filter((id) =>
			Object.hasOwn(pins[id]?.compat ?? {}, "openRouterRouting"),
		);
		const total = models.filter((m) => m.provider === "openrouter").length;
		const pinned = pinnedIds
			.map((id) => {
				const m = models.find((x) => x.provider === "openrouter" && x.id === id);
				return `${id}${m ? "" : " (not in catalog!)"}\n    ${describePin(pins[id]?.compat?.openRouterRouting)}`;
			})
			.join("\n");
		ctx.ui.notify(
			`/provider: ${total} OpenRouter models in catalog, ${
				pinnedIds.length
			} pinned${pinned ? `\n\n${pinned}` : ""}`,
			"info",
		);
		return;
	}
	const model = resolveModel(ctx, modelQuery);
	if (!model) return;
	const eps = await fetchEndpointsOrWarn(ctx, model);
	if (!eps) return;
	const pin = describePin(pinFor(readModelsJson(), model.id));
	const lines = eps
		.map((e, i) => `${String(i + 1).padStart(2)}. ${endpointLine(e)}`)
		.join("\n");
	ctx.ui.notify(
		`/provider: ${model.id} — ${eps.length} active endpoints\npin: ${pin}\n\n${lines}`,
		"info",
	);
}

async function cmdStatus(ctx: ExtensionCommandContext): Promise<void> {
	await cmdList(ctx, undefined);
}

async function cmdOrder(
	ctx: ExtensionCommandContext,
	tokens: string[],
	hard: boolean,
): Promise<void> {
	const { modelQuery, rest } = splitModelArg(ctx, tokens);
	if (rest.length === 0) {
		ctx.ui.notify(
			"/provider: usage: order [model] <tag> [tag...] (or `only [model] <tag...>`)",
			"warning",
		);
		return;
	}
	const model = resolveModel(ctx, modelQuery);
	if (!model || refusedRouting(ctx, model.id)) return;
	const eps = await fetchEndpointsOrWarn(ctx, model);
	if (!eps) return;
	const known = new Set(eps.map((e) => e.tag));
	const tags = rest;
	const unknown = tags.filter((t) => !known.has(t));
	if (unknown.length > 0) {
		ctx.ui.notify(
			`/provider: unknown endpoint tags: ${unknown.join(", ")}`,
			"warning",
		);
		return;
	}
	const routing = hard ? { only: tags } : { order: tags, allow_fallbacks: true };
	await applyPin(ctx, model.id, routing);
}

async function cmdSort(
	ctx: ExtensionCommandContext,
	tokens: string[],
): Promise<void> {
	const { modelQuery, rest } = splitModelArg(ctx, tokens);
	const key = rest[0] ?? "price";
	if (
		!["price", "cheapest", "throughput", "tps", "uptime", "latency"].includes(key)
	) {
		ctx.ui.notify(
			`/provider: unknown sort key "${key}" — use price, latency, throughput or uptime`,
			"warning",
		);
		return;
	}
	const model = resolveModel(ctx, modelQuery);
	if (!model || refusedRouting(ctx, model.id)) return;
	const eps = await fetchEndpointsOrWarn(ctx, model);
	if (!eps) return;
	const sorted = sortEndpoints(eps, key);
	const best = sorted[0]!;
	if (
		(key === "price" || key === "cheapest") &&
		!Number.isFinite(endpointCost(best))
	) {
		ctx.ui.notify(
			"/provider: no endpoint has complete valid pricing; routing was not changed",
			"warning",
		);
		return;
	}
	await applyPin(ctx, model.id, {
		order: [best.tag],
		allow_fallbacks: true,
	});
	const top = sorted.slice(0, 5).map(endpointLine).join("\n");
	ctx.ui.notify(
		`/provider: ${model.id} pinned to ${best.tag} (by ${key})\n\n${top}`,
		"info",
	);
}

async function cmdClear(
	ctx: ExtensionCommandContext,
	modelQuery: string | undefined,
	allPins: boolean,
): Promise<void> {
	const json = readModelsJson();
	if (allPins) {
		const ids = Object.keys(json.providers?.openrouter?.modelOverrides ?? {}).filter((id) => pinFor(json, id) !== undefined);
		if (ids.length === 0) {
			ctx.ui.notify("/provider: no pins to remove", "warning");
			return;
		}
		for (const id of ids) await writeRouting(id, undefined);
		ctx.ui.notify(`/provider: removed all ${ids.length} pin(s)`, "info");
		await refreshRegistry(ctx);
		return;
	}
	const model = resolveModel(ctx, modelQuery);
	if (!model) return;
	if (pinFor(json, model.id) === undefined) {
		ctx.ui.notify(`/provider: no pin for ${model.id}`, "warning");
		return;
	}
	await writeRouting(model.id, undefined);
	ctx.ui.notify(`/provider: removed pin for ${model.id}`, "info");
	await refreshRegistry(ctx);
}

async function cmdJson(
	ctx: ExtensionCommandContext,
	raw: string,
): Promise<void> {
	const prefix = raw.match(/^(\S+)\s+([\s\S]*)$/);
	const modelQuery =
		prefix && !raw.startsWith("{") && findModel(ctx, prefix[1]!)
			? prefix[1]
			: undefined;
	const jsonArg = modelQuery ? prefix![2]! : raw;
	const model = resolveModel(ctx, modelQuery);
	if (!model) return;
	let routing: unknown;
	try {
		routing = JSON.parse(jsonArg);
	} catch {
		ctx.ui.notify("/provider: invalid JSON", "warning");
		return;
	}
	if (
		typeof routing !== "object" ||
		routing === null ||
		Array.isArray(routing)
	) {
		ctx.ui.notify("/provider: routing value must be a JSON object", "warning");
		return;
	}
	const value = routing as Record<string, unknown>;
	for (const key of ["only", "order", "ignore"]) {
		if (Object.hasOwn(value, key) && !endpointTags(value[key])) {
			ctx.ui.notify(
				`/provider: routing ${key} must be an array of nonempty endpoint tags; configuration was not changed`,
				"warning",
			);
			return;
		}
	}
	if (
		Object.hasOwn(value, "allow_fallbacks") &&
		typeof value.allow_fallbacks !== "boolean"
	) {
		ctx.ui.notify(
			"/provider: routing allow_fallbacks must be a boolean; configuration was not changed",
			"warning",
		);
		return;
	}
	await applyPin(ctx, model.id, routing as Record<string, unknown>);
}

// ── Interactive pick ───────────────────────────────────────────────────

async function cmdInteractive(ctx: ExtensionCommandContext): Promise<void> {
	const model = resolveModel(ctx, undefined);
	if (!model || refusedRouting(ctx, model.id)) return;
	const eps = await fetchEndpointsOrWarn(ctx, model);
	if (!eps) return;
	const options = eps.map((e) => endpointLine(e));
	if (!ctx.hasUI) {
		ctx.ui.notify(
			`/provider: ${model.id} — ${eps.length} active endpoints\n\n${options.join("\n")}\n\ninteractive select needs a TUI; use /provider sort <price|latency|throughput|uptime> to pick automatically`,
			"info",
		);
		return;
	}
	const picked = await ctx.ui.select(
		`Select serving provider for ${model.id} (soft pin with fallback)`,
		options,
	);
	if (!picked) return;
	await applyPin(ctx, model.id, {
		order: [pickedTag(picked)],
		allow_fallbacks: true,
	});
	ctx.ui.notify(
		`/provider: ${model.id} → ${pickedTag(picked)} (soft pin)`,
		"info",
	);
}

function pickedTag(line: string): string {
	return line.split(" · ")[0]!.trim();
}

// ── Per-model provider choice and OpenRouter upstream ─────────────────

function routingSettings(): SettingsManager {
	return SettingsManager.create(AGENT_DIR, AGENT_DIR);
}

/** `[model] <value>`: the model is the first token when it names a known id, else the session's model. */
function modelAndValue(
	ctx: ExtensionCommandContext,
	tokens: string[],
): { modelId: string | undefined; value: string | undefined } {
	const models = ctx.modelRegistry.getAll();
	const first = tokens[0];
	if (first !== undefined && providersFor(models, first).length > 0) {
		return { modelId: first, value: tokens[1] };
	}
	if (tokens.length > 1) return { modelId: first, value: tokens[1] };
	return { modelId: ctx.model?.id, value: first };
}

function cmdProviders(ctx: ExtensionCommandContext, query: string | undefined): void {
	const modelId = query ?? ctx.model?.id;
	if (!modelId) {
		ctx.ui.notify("/provider providers: no model selected — pass a model id", "warning");
		return;
	}
	const [entry] = buildChoiceEntries(
		ctx.modelRegistry.getAll().filter((m) => m.id.toLowerCase() === modelId.toLowerCase()),
		{
			modelProviders: routingSettings().getModelProviders(),
			openrouterUpstream: routingSettings().getOpenrouterUpstreams(),
		},
	);
	if (!entry) {
		ctx.ui.notify(`/provider: unknown model "${modelId}"`, "warning");
		return;
	}
	ctx.ui.notify(
		`/provider: ${entry.id} is offered by ${entry.providers.join(", ")}\nchosen: ${entry.preferred ?? "none (a bare id with several providers is refused)"}${
			entry.providers.includes("openrouter") ? `\nOpenRouter upstream: ${entry.upstream ?? "none"}` : ""
		}`,
		"info",
	);
}

function cmdUse(ctx: ExtensionCommandContext, tokens: string[]): void {
	const { modelId, value } = modelAndValue(ctx, tokens);
	if (!modelId || !value) {
		ctx.ui.notify("/provider: usage: use [model] <provider>  (or `use [model] clear`)", "warning");
		return;
	}
	const settings = routingSettings();
	try {
		if (value === "clear") {
			settings.setModelProviderChoice(modelId, null);
			ctx.ui.notify(`/provider: provider choice for ${modelId} cleared`, "info");
			return;
		}
		const chosen = validateProviderChoice(ctx.modelRegistry.getAll(), modelId, value);
		settings.setModelProviderChoice(chosen.modelId, chosen.provider);
		ctx.ui.notify(`/provider: ${chosen.modelId} → ${chosen.provider}`, "info");
	} catch (error) {
		ctx.ui.notify(`/provider: ${(error as Error).message}`, "warning");
	}
}

async function cmdUpstream(ctx: ExtensionCommandContext, tokens: string[]): Promise<void> {
	const { modelId, value } = modelAndValue(ctx, tokens);
	if (!modelId || !value) {
		ctx.ui.notify("/provider: usage: upstream [model] <slug>  (or `upstream [model] clear`)", "warning");
		return;
	}
	try {
		const clear = value === "clear";
		// A set uses the catalogue spelling of the id; a clear matches any casing in writeUpstreamPin.
		const checked = clear
			? { modelId, upstream: null }
			: validateUpstreamChoice(ctx.modelRegistry.getAll(), modelId, value);
		const written = await writeUpstreamPin({
			modelId: checked.modelId,
			upstream: checked.upstream,
			readModelsJson,
			writeModelsJson,
			settings: routingSettings(),
		});
		ctx.ui.notify(
			clear
				? `/provider: OpenRouter upstream for ${checked.modelId} cleared`
				: `/provider: ${checked.modelId} → OpenRouter upstream ${checked.upstream} only, no fallback`,
			"info",
		);
		if (written.foreignRoutingKept) {
			ctx.ui.notify(
				`/provider: routing for ${checked.modelId} was set another way (order or multi-endpoint list) and was left; use /provider clear to remove it`,
				"warning",
			);
		}
		void refreshRegistry(ctx);
	} catch (error) {
		ctx.ui.notify(`/provider: ${(error as Error).message}`, "warning");
	}
}

function cmdSaved(ctx: ExtensionCommandContext): void {
	const settings = routingSettings();
	const providers = Object.entries(settings.getModelProviders());
	const pins = Object.entries(readModelsJson().providers?.openrouter?.modelOverrides ?? {})
		.filter(([, o]) => o?.compat?.openRouterRouting !== undefined)
		.map(([id, o]) => {
			const routing = o!.compat!.openRouterRouting!;
			const slug = Object.keys(routing).length === 2 ? upstreamOfRouting(routing) : undefined;
			return slug ? `${id} → OpenRouter upstream ${slug}` : `${id} → ${describePin(routing)}`;
		});
	const lines = [
		...providers.map(([id, p]) => `${id} → ${p}`),
		...pins,
	];
	ctx.ui.notify(
		lines.length ? `/provider: saved choices\n${lines.join("\n")}` : "/provider: no saved choices",
		"info",
	);
}

// ── Command registration ───────────────────────────────────────────────

async function handle(
	args: string,
	ctx: ExtensionCommandContext,
): Promise<void> {
	const tokens = args
		.trim()
		.split(/[\s,]+/)
		.filter(Boolean);
	const sub = tokens[0] as Subcommand;
	const rest = tokens.slice(1);
	switch (sub) {
		case "list":
			await cmdList(ctx, rest[0]);
			return;
		case "status":
			await cmdStatus(ctx);
			return;
		case "order":
			await cmdOrder(ctx, rest, false);
			return;
		case "only":
			await cmdOrder(ctx, rest, true);
			return;
		case "sort":
			await cmdSort(ctx, rest);
			return;
		case "clear":
			await cmdClear(ctx, rest[0], false);
			return;
		case "reset":
			await cmdClear(ctx, undefined, true);
			return;
		case "providers":
			cmdProviders(ctx, rest[0]);
			return;
		case "use":
			cmdUse(ctx, rest);
			return;
		case "upstream":
			await cmdUpstream(ctx, rest);
			return;
		case "saved":
			cmdSaved(ctx);
			return;
		case "json":
			await cmdJson(ctx, args.trimStart().slice(4).trimStart());
			return;
		case undefined:
			await cmdInteractive(ctx);
			return;
		default:
			ctx.ui.notify(
				`/provider: unknown subcommand "${sub}" — try ${SUBCOMMANDS.join(", ")}`,
				"warning",
			);
	}
}

function completions(argumentPrefix: string): AutocompleteItem[] | null {
	const tokens = argumentPrefix
		.trim()
		.split(/[\s,]+/)
		.filter(Boolean);
	if (tokens.length <= 1) {
		return SUBCOMMANDS.filter((s) => s.startsWith(tokens[0] ?? "")).map((s) => ({
			value: s,
			label: s,
		}));
	}
	return null;
}

export default async function registerProviderCommand(
	pi: ExtensionAPI,
): Promise<void> {
	const options = {
		description:
			"Choose which provider runs a model, and which upstream serves an OpenRouter model (saved).",
		getArgumentCompletions: completions,
		handler: handle,
	};
	pi.registerCommand("provider", options);
}
