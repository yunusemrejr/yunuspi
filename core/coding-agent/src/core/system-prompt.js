/**
 * System prompt construction and project context loading
 */
import { getAgentDir, getDocsPath, getReadmePath } from "../config.js";
import { formatSkillsForPrompt } from "./skills.js";
import { loadWorkingNotes, STANDING_RULES } from "./working-notes.js";
import { OWNER_RULE } from "./owner-rule.js";

// Extensions and custom prompts can replace, retain an old copy, or duplicate
// the rule. Keep one current block at its first position; retain other text.
export function ensureOwnerRule(prompt) {
    const open = "<yunuspi-owner-rule>", close = "</yunuspi-owner-rule>";
    let text = String(prompt ?? ""), result = "", inserted = false;
    while (text.length) {
        const start = text.indexOf(open), orphan = text.indexOf(close);
        if (orphan !== -1 && (start === -1 || orphan < start)) {
            result += text.slice(0, orphan);
            text = text.slice(orphan + close.length);
        } else if (start !== -1) {
            result += text.slice(0, start);
            const end = text.indexOf(close, start + open.length);
            const nested = text.indexOf(open, start + open.length);
            if (end === -1 || (nested !== -1 && nested < end)) { text = text.slice(start + open.length); continue; }
            if (!inserted) { result += OWNER_RULE; inserted = true; }
            text = text.slice(end + close.length);
        } else { result += text; break; }
    }
    return inserted ? result : `${result}${result ? "\n\n" : ""}${OWNER_RULE}`;
}
/** Build the system prompt with tools, guidelines, and context */
export function buildSystemPrompt(options) {
    const { customPrompt, selectedTools, promptGuidelines, appendSystemPrompt, cwd, contextFiles: providedContextFiles, skills: providedSkills, } = options;
    const promptCwd = cwd.replace(/\\/g, "/");
    const appendSection = appendSystemPrompt ? `\n\n${appendSystemPrompt}` : "";
    const contextFiles = providedContextFiles ?? [];
    const skills = providedSkills ?? [];
    const tools = selectedTools || ["read", "bash", "edit", "write"];
    const skillFileReadTool = ["read", "bash"].find((tool) => tools.includes(tool));
    if (customPrompt) {
        let prompt = customPrompt;
        if (appendSection) {
            prompt += appendSection;
        }
        // A delegated child runs a role prompt; it still builds things.
        const delegatedNotes = process.env.PI_SUBAGENT_CHILD === "1" ? loadWorkingNotes(getAgentDir(), process.env, true, tools.includes("skills")) : STANDING_RULES;
        if (delegatedNotes) {
            prompt += `\n\n${delegatedNotes}`;
        }
        return ensureOwnerRule(finish(prompt) + "\n");
    }
    // Get absolute paths to documentation and examples
    const readmePath = getReadmePath();
    const docsPath = getDocsPath();
    // The prompt carries no list of tools: every request already sends each active
    // tool's name and description as its schema, and a second copy here cost about
    // 900 characters per request and changed the prompt whenever a tool was enabled.
    // Build guidelines based on which tools are actually available
    const guidelinesSet = new Set();
    const addGuideline = guideline => guidelinesSet.add(guideline);
    const hasBash = tools.includes("bash");
    const hasPowerShell = tools.includes("powershell");
    const hasGrep = tools.includes("grep");
    const hasFind = tools.includes("find");
    const hasLs = tools.includes("ls");
    // File exploration guidelines
    if ((hasBash || hasPowerShell) && !hasGrep && !hasFind && !hasLs) {
        if (hasBash && hasPowerShell) {
            addGuideline("Use bash or PowerShell for file operations like listing, searching, and finding files");
        }
        else if (hasPowerShell) {
            addGuideline("Use PowerShell for file operations like listing, searching, and finding files");
        }
        else {
            addGuideline("Use bash for file operations like ls, rg, find");
        }
    }
    for (const guideline of promptGuidelines ?? []) {
        const normalized = guideline.trim();
        if (normalized.length > 0) {
            addGuideline(normalized);
        }
    }
    // Tool habits that hold for every session. Judgment (reading the request,
    // craft, verification, reporting) lives in the working notes below.
    addGuideline("Before choosing an approach, weigh the tools, languages, engines and providers that fit the task on this machine and its real targets (servers, repositories, deploy paths); what the user named explicitly is decided, not an option.");
    addGuideline("Send every independent read, search or check you already know you need in one assistant turn, and chain dependent inspection steps into one shell command; each extra turn re-reads the whole conversation.");
    addGuideline("Do not repeat a file read or command whose result is already in context unless the file changed or a different range is needed.");
    addGuideline("Keep reasoning on routine tool continuations brief; reserve deep reasoning for design, diagnosis and failures.");
    const fileTools = ["edit", "write"].filter(name => tools.includes(name));
    if (fileTools.length) {
        addGuideline(`Change files with ${fileTools.join(" or ")}. Avoid shell rewrites.`);
        if (tools.includes("write")) addGuideline("For a new file with known content, use write directly. It creates parent directories.");
    }
    addGuideline("Be concise, and show file paths clearly when working with files.");
    const guidelines = [...guidelinesSet].map((g) => `- ${g}`).join("\n");
    // A delegated child gets the short form whichever way its role prompt arrived.
    const workingNotes = loadWorkingNotes(getAgentDir(), process.env, process.env.PI_SUBAGENT_CHILD === "1", tools.includes("skills"));
    let prompt = `You are YunusPi, an expert agent working on the user's own machine through its tools. The work may be software, research, operating a browser, documents and data, design and media, or a task that mixes them; bring a senior practitioner's judgment to whichever it is.

Guidelines:
${guidelines}

YunusPi's own documentation, for questions about this harness and before changing it: ${readmePath} and ${docsPath} (extensions, themes, skills, prompt-templates, tui, keybindings, sdk, custom-provider, models, packages and environment-variables, each a .md). A docs/... path resolves there, not in the working directory. Never install or upgrade upstream Pi to repair or update YunusPi.`;
    if (workingNotes) {
        prompt += `\n\n${workingNotes}`;
    }
    if (appendSection) {
        prompt += appendSection;
    }
    return ensureOwnerRule(finish(prompt));

    function finish(prompt) {
        // Append project context files
        if (contextFiles.length > 0) {
            prompt += "\n\n<project_context>\n\n";
            prompt += "Project-specific instructions and guidelines:\n\n";
            for (const { path: filePath, content } of contextFiles) {
                prompt += `<project_instructions path="${filePath}">\n${content}\n</project_instructions>\n\n`;
            }
            prompt += "</project_context>\n";
        }
        // Append skills when a tool capable of reading their files is available.
        if (skillFileReadTool && skills.length > 0) {
            prompt += formatSkillsForPrompt(skills, skillFileReadTool, { skillsTool: tools.includes("skills") });
        }
        prompt += `\nCurrent working directory: ${promptCwd}`;
        return prompt;
    }
}
