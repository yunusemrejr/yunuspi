import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { GateReceipt } from "./completion-gate.ts";

export const DELIVERY_VERSION = "delivery-review-v1";

/** Infer only an explicit project-root README request. A nested path, example,
 * question or tentative suggestion is not a contract to create a file. */
export function readmeRequirement(text: string, previous = false): boolean {
	let required = previous;
	for (const sentence of text.replace(/```[\s\S]*?```/g, "").split(/\n|(?<=[.!?])\s+/)) {
		const words = sentence.trim().replace(/^[-*•]\s+/, "");
		if (words.endsWith("?") || !/\bREADME\.md\b/i.test(words)) continue;
		if (/^(?:(?:actually|also|please|instead)[, ]+)*(?:skip|omit|drop|(?:do not|don't|never) (?:write|add|create|include|update)) (?:the |a )?`?README\.md(?![\w/-]|\.\w)/i.test(words)) required = false;
		else if (/^(?:(?:actually|also|please|instead)[, ]+)*(?:write|add|create|include|update) (?:the |a )?`?README\.md(?![\w/-]|\.\w)/i.test(words)) required = true;
	}
	return required;
}

export function documentationGap(cwd: string, required: boolean): GateReceipt[] {
	if (!required) return [];
	try {
		const file = lstatSync(join(cwd, "README.md"));
		if (file.isFile() && file.size > 0) return [];
	} catch { /* Absence and denied metadata both leave the requested result unverified. */ }
	return [{ source: DELIVERY_VERSION, id: "ENG1", state: "unverified", requiresUserWaiver: true,
		line: "ENG1. I could not confirm a nonempty README.md file in the project root. Inspect the destination, supply the requested instructions and try the documented steps." }];
}

/** A missing or locally changed skill must not replace the shipped rules.
 * The core already carries the essential checks, including with extensions off. */
export function installedReview(agent: string): { source: "skill" | "recovered" | "core"; guide?: string } {
	const path = "skills/delivery-review/SKILL.md";
	let expected: string;
	try {
		expected = JSON.parse(readFileSync(join(agent, "installation.json"), "utf8")).managedFiles[path];
		if (!/^[a-f0-9]{64}$/.test(expected)) return { source: "core" };
	} catch { return { source: "core" }; }
	for (const candidate of [path, "runtime/delivery-review.md"]) {
		try {
			const file = join(agent, candidate);
			const stat = lstatSync(file);
			if (!stat.isFile() || stat.size > 64 * 1024) continue;
			const guide = readFileSync(file, "utf8");
			if (createHash("sha256").update(guide).digest("hex") !== expected) continue;
			if (!guide.includes("# Delivery rulebook v1")) continue;
			return candidate === path ? { source: "skill" } : { source: "recovered", guide };
		} catch { /* Try the packaged reference, then the core's embedded checks. */ }
	}
	return { source: "core" };
}

/** Only an explicit request for the file itself justifies a source-only retry.
 * Examples and documentation can legitimately include Markdown fences. */
export function sourceOnlyRequest(text: string): boolean {
	const instruction = text.split("\n", 1)[0].trim();
	return /^(?:please\s+)?(?:return|output|give me)\s+(?:only|just)\s+(?:the\s+)?(?:complete\s+|full\s+|raw\s+)?contents of\s+`?[\w./-]+\.[cm]?js`?(?=[\s.,!]|$)/i.test(instruction)
		&& !/\b(?:in|as|use|include|with)\s+(?:a\s+)?(?:markdown|fenced|code block)\b/i.test(text);
}

/** Large clones belong to code_quality. Two single-expression functions can
 * duplicate a business rule below its line threshold. Inspect complete JS only. */
export async function repeatedPolicy(source: string): Promise<string | undefined> {
	if (source.length > 24_000 || !source.includes("?") || !source.includes("function")) return;
	try {
		const { parse } = await import("acorn");
		const program = parse(source, { ecmaVersion: "latest", sourceType: "module" });
		const owners = new Map<string, string>();
		for (const statement of program.body) {
			const fn = statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
			if (fn?.type !== "FunctionDeclaration" || !fn.id || fn.body.body.length !== 1) continue;
			const ret = fn.body.body[0];
			if (ret.type !== "ReturnStatement" || ret.argument?.type !== "ConditionalExpression") continue;
			// Compare the syntax tree including names, literal values and defaults.
			const key = JSON.stringify([fn.params, ret.argument], (k, v) => k === "start" || k === "end" ? undefined : v);
			const previous = owners.get(key);
			if (previous) return `ENG1. ${previous} and ${fn.id.name} repeat a conditional. If both implement the same rule, give it one owner and verify both entry points around its boundary. Preserve independent rules and the requested output format.`;
			owners.set(key, fn.id.name);
		}
	} catch { /* Partial edits and unsupported syntax need the language's own checker. */ }
}
