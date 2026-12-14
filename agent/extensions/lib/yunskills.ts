/**
 * `skills`: the machine's skill inventory (`~/.local/share/yunskills`), as one native tool.
 *
 * The launcher answers one JSON request on stdin with one envelope on stdout, the same
 * contract `yunuschrome` uses, so both go through lib/local-cli.ts. The schema mirrors the
 * MCP tool the launcher also serves (`asset` name `skills`), and the launcher validates
 * again, so an unknown action or field is refused there with its own message.
 */
import { Type } from "typebox";
import { callLocalCli, findLocalLauncher, LOCAL_CLI_TIMEOUT_MS } from "./local-cli.ts";
import { choices } from "./tool-schema.ts";

export const SKILL_ACTIONS = ["list", "categories", "search", "show", "compare", "suggest", "harness", "duplicates", "refresh", "help"] as const;

export const SKILLS_DESCRIPTION =
  "Look up the agent skills (SKILL.md files) installed on this machine across the owner's harnesses. " +
  "Call it before choosing an approach for a kind of work (design, video, data, backend, documents, debugging), when you are unsure which skill fits, and when two skills overlap. " +
  "Use suggest with query for a task, search with query for keywords, show with name to read a guide, compare with names for alternatives. Also list, categories, harness, duplicates, refresh, help. " +
  "Skills are ideas to weigh, not orders: read one, compare it with your own approach, and adapt only what is better. Start with action help if unsure.";

export const skillsParameters = Type.Object({
  action: choices(SKILL_ACTIONS),
  query: Type.Optional(Type.String({ maxLength: 2000, description: "Words for search, or the task for suggest." })),
  names: Type.Optional(Type.Array(Type.String(), { maxItems: 10, description: 'Skill names for compare; "name@2" picks variant 2.' })),
  name: Type.Optional(Type.String({ maxLength: 200, description: "Skill name for show, or harness name for harness." })),
  harness: Type.Optional(Type.String({ maxLength: 100, description: "Filter for list: yunusclaude, yunuscodex, yunusantigravity or yunuspi." })),
  category: Type.Optional(Type.String({ maxLength: 100, description: 'Filter for list, for example "design & UI".' })),
  variant: Type.Optional(Type.Integer({ minimum: 1, maximum: 1000, description: "Variant number when a name has differing content." })),
  offset: Type.Optional(Type.Integer({ minimum: 0, maximum: 100_000_000, description: "show: character offset into the body." })),
  max: Type.Optional(Type.Integer({ minimum: 1, maximum: 100_000, description: "show: characters to return (default 12000)." })),
}, { additionalProperties: false });

export const findYunusSkills = (env: NodeJS.ProcessEnv = process.env): string | undefined => findLocalLauncher("yunskills", env);

/** One `yunskills call`; a launcher failure keeps its own text and code. */
export async function callYunusSkills(launcher: string, params: Record<string, unknown>, signal?: AbortSignal, timeout = LOCAL_CLI_TIMEOUT_MS) {
  try {
    const required = params.action === "search" || params.action === "suggest" ? "query"
      : params.action === "show" ? "name" : undefined;
    if (required && (typeof params[required] !== "string" || !String(params[required]).trim()))
      throw new Error(`skills: ${params.action} requires a nonempty ${required}.`);
    if (params.action === "compare" && (!Array.isArray(params.names) || params.names.length < 2 || params.names.some(name => typeof name !== "string" || !name.trim())))
      throw new Error("skills: compare requires names with at least two skill names.");
    const response = await callLocalCli(launcher, params, { label: "skills", signal, timeout });
    const text = typeof response.text === "string" && response.text
      ? response.text
      : [response.code, response.error].filter(Boolean).join(": ") || (response.ok ? "" : "skills: tool error.");
    return { content: [{ type: "text" as const, text }], details: (response.data as Record<string, unknown>) ?? {}, ...(!response.ok ? { isError: true } : {}) };
  } catch (error) {
    return { content: [{ type: "text" as const, text: error instanceof Error ? error.message : String(error) }], details: {}, isError: true };
  }
}
