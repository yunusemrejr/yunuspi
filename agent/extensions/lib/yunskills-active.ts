/**
 * Whether this machine's `yunskills` inventory is reachable from the session.
 *
 * One detection for every caller that gains a conditional route to it: the
 * `skills` tool registers itself only with an executable launcher, and the
 * guidance that used to order a read of a named skill (boost presets, subagent
 * injection, the facts line, the catalogue line) reminds the model of that tool
 * on the same machine instead. `YUNSKILLS_BIN` is authoritative and a broken
 * value means absent, matching the adapter, so presence never disagrees between
 * the tool and the wording. Callers keep their previous text when this is
 * false, and ask per call, never at module load.
 */
import { findLocalLauncher } from "./local-cli.ts";

export const yunskillsActive = (env: NodeJS.ProcessEnv = process.env): boolean =>
  findLocalLauncher("yunskills", env) !== undefined;

/** How every session is told to treat a skill; core/coding-agent/src/core/skills.js carries the same sentence for the catalogue line (tests keep them equal). */
export const SKILLS_STANCE = "Skills are ideas to weigh, not orders: understand one, compare it with your own approach, adapt only what is genuinely better.";

/** The reminder that replaces an order to read a skill: look fitting ones up, then weigh them. A matcher may add the names it found. */
export const skillsReminder = (candidates: readonly string[] = []): string =>
  `Skills: before choosing an approach, look up fitting skills with the skills tool (suggest, search, compare).${candidates.length ? ` Skills suggests looking at: ${candidates.join(", ")}.` : ""} ${SKILLS_STANCE}`;
