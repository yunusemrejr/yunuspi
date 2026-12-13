import type { BigIntStats } from "node:fs";
import type { ResourceDiagnostic } from "./diagnostics.ts";
import { type SourceInfo } from "./source-info.ts";
export interface SkillFrontmatter {
    name?: string;
    description?: string;
    "disable-model-invocation"?: boolean;
    [key: string]: unknown;
}
export interface Skill {
    name: string;
    description: string;
    filePath: string;
    baseDir: string;
    sourceInfo: SourceInfo;
    disableModelInvocation: boolean;
}
export interface LoadSkillsResult {
    skills: Skill[];
    diagnostics: ResourceDiagnostic[];
}
export interface LoadSkillsFromDirOptions {
    /** Directory to scan for skills */
    dir: string;
    /** Source identifier for these skills */
    source: string;
}
/**
 * Load skills from a directory.
 *
 * Discovery rules:
 * - if a directory contains SKILL.md, treat it as a skill root and do not recurse further
 * - otherwise, load direct .md children in the root
 * - recurse into subdirectories to find SKILL.md
 */
export declare function loadSkillsFromDir(options: LoadSkillsFromDirOptions): LoadSkillsResult;
/**
 * Format skills for inclusion in a system prompt.
 * Uses XML format per Agent Skills standard.
 * See: https://agentskills.io/integrate-skills
 *
 * Skills with disableModelInvocation=true are excluded from the prompt
 * (they can only be invoked explicitly via /skill:name commands).
 */
/** The <available_skills> block alone, with the same capped descriptions the prompt carries. */
export declare function formatSkillCatalogBlock(skills: Skill[]): string;
/** The stance every skill is read with: an idea to weigh, never an order. */
export declare const SKILLS_STANCE: string;
export declare function formatSkillsForPrompt(skills: Skill[], fileReadTool?: "read" | "bash", options?: {
    skillsTool?: boolean;
}): string;
/** Parsed metadata only. Skill contents and collision decisions are not cached. */
export type SkillMetadataCache = Map<string, {
    revision: BigIntStats;
    frontmatter: Pick<SkillFrontmatter, "name" | "description" | "disable-model-invocation">;
}>;
export interface LoadSkillsOptions {
    /** Working directory for project-local skills. */
    cwd: string;
    /** Agent config directory for global skills. */
    agentDir: string;
    /** Explicit skill paths (files or directories) */
    skillPaths: string[];
    /** Include default skills directories. */
    includeDefaults: boolean;
    /** Internal snapshot for a subsequent extension resource pass. */
    metadataCache?: SkillMetadataCache;
}
/**
 * Load skills from all configured locations.
 * Returns skills and any validation diagnostics.
 */
export declare function loadSkills(options: LoadSkillsOptions): LoadSkillsResult;
