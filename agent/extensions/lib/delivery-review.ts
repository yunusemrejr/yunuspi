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
