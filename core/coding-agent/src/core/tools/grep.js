import { readFile as fsReadFile, stat as fsStat } from "node:fs/promises";
import { createInterface } from "node:readline";
import { spawn } from "child_process";
import path from "path";
import { Type } from "typebox";
import { ensureTool } from "../../utils/tools-manager.js";
import { resolveToCwd } from "./path-utils.js";
import { missingPathHint, withHint } from "./path-hints.js";
import { grepRenderers } from "./renderers/grep.js";
import { wrapToolDefinition } from "./tool-definition-wrapper.js";
import { DEFAULT_MAX_BYTES, formatSize, GREP_MAX_LINE_LENGTH, truncateHead, truncateLine, } from "./truncate.js";
import { spillToolOutput } from "./spill-output.js";
const grepSchema = Type.Object({
    pattern: Type.String({ description: "Regex or literal string." }),
    path: Type.Optional(Type.String({ description: "Directory or file; default is the current directory." })),
    glob: Type.Optional(Type.String({ description: "Only files matching this glob, e.g. '*.ts' or '**/*.spec.ts'." })),
    ignoreCase: Type.Optional(Type.Boolean()),
    literal: Type.Optional(Type.Boolean({ description: "Treat the pattern as a literal string." })),
    context: Type.Optional(Type.Number({ description: "Lines shown before and after each match." })),
    limit: Type.Optional(Type.Number({ description: "Maximum matches; default 100." })),
});
export const grepToolSystemPromptContribution = {
    snippet: "Search file contents for patterns (respects .gitignore)",
    guidelines: [],
};
const DEFAULT_LIMIT = 100;
const defaultGrepOperations = {
    isDirectory: async (p) => (await fsStat(p)).isDirectory(),
    readFile: (p) => fsReadFile(p, "utf-8"),
};
const GROUP_INDENT = "  ";
const formatFlatRow = (row) => `${row.file}${row.marker}${row.line}${row.marker} ${row.text}`;
/**
 * Group a run of rows from the same file: the path once as `path:`, then
 * `  line: text` rows; context rows keep their `-` marker. The grouped form is
 * lossless because every row keeps its line number and marker, and a run whose
 * grouped form is not shorter stays flat. A single match, or one match per
 * file, therefore keeps the form the command printed.
 */
const groupMatchRows = (rows) => {
    const output = [];
    for (let start = 0; start < rows.length;) {
        const file = rows[start].file;
        let end = start;
        let matchCount = 0;
        while (end < rows.length && rows[end].file === file) {
            if (rows[end].marker === ":")
                matchCount++;
            end++;
        }
        const run = rows.slice(start, end);
        if (matchCount > 1) {
            const flatRows = run.map(formatFlatRow).join("\n");
            const groupedRows = [`${file}:`, ...run.map((row) => `${GROUP_INDENT}${row.line}${row.marker} ${row.text}`)].join("\n");
            if (groupedRows.length < flatRows.length) {
                output.push(groupedRows);
                start = end;
                continue;
            }
        }
        for (const row of run)
            output.push(formatFlatRow(row));
        start = end;
    }
    return output;
};
export function createGrepToolDefinition(cwd, options) {
    const customOps = options?.operations;
    return {
        name: "grep",
        label: "grep",
        description: `Search file contents for a pattern; returns matching lines with their file and line number. Respects .gitignore. Cut at ${DEFAULT_LIMIT} matches or ${DEFAULT_MAX_BYTES / 1024}KB, and long lines at ${GREP_MAX_LINE_LENGTH} characters.`,
        promptSnippet: grepToolSystemPromptContribution.snippet,
        parameters: grepSchema,
        async execute(_toolCallId, { pattern, path: searchDir, glob, ignoreCase, literal, context, limit, }, signal, _onUpdate, ctx) {
            return new Promise((resolve, reject) => {
                if (signal?.aborted) {
                    reject(new Error("Operation aborted"));
                    return;
                }
                let settled = false;
                let aborted = false;
                let stopChild = () => {};
                const onAbort = () => {
                    aborted = true;
                    stopChild();
                };
                const detachAbort = () => {
                    signal?.removeEventListener("abort", onAbort);
                };
                const settle = (fn) => {
                    if (!settled) {
                        settled = true;
                        detachAbort();
                        fn();
                    }
                };
                signal?.addEventListener("abort", onAbort, { once: true });
                (async () => {
                    try {
                        const rgPath = await ensureTool("rg");
                        if (aborted || signal?.aborted) {
                            settle(() => reject(new Error("Operation aborted")));
                            return;
                        }
                        if (!rgPath) {
                            settle(() => reject(new Error("ripgrep (rg) is not available and could not be downloaded")));
                            return;
                        }
                        const searchPath = resolveToCwd(searchDir || ".", ctx?.cwd || cwd);
                        const ops = customOps ?? defaultGrepOperations;
                        let isDirectory;
                        try {
                            isDirectory = await ops.isDirectory(searchPath);
                        }
                        catch {
                            settle(() => reject(new Error(withHint(`Path not found: ${searchPath}`, customOps ? "" : missingPathHint(searchDir || ".", searchPath, ctx?.cwd || cwd)))));
                            return;
                        }
                        if (aborted || signal?.aborted) {
                            settle(() => reject(new Error("Operation aborted")));
                            return;
                        }
                        const contextValue = context && context > 0 ? context : 0;
                        const parsedLimit = typeof limit === "number" && Number.isFinite(limit) ? Math.floor(limit) : DEFAULT_LIMIT;
                        const effectiveLimit = Math.max(1, parsedLimit);
                        const formatPath = (filePath) => {
                            if (isDirectory) {
                                const relative = path.relative(searchPath, filePath);
                                if (relative && relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative)) {
                                    return relative.replace(/\\/g, "/");
                                }
                            }
                            return path.basename(filePath);
                        };
                        const MAX_CACHE_FILES = 64;
                        const MAX_CONTEXT_FILE_BYTES = 16 * 1024 * 1024;
                        const fileCache = new Map();
                        const getFileLines = async (filePath) => {
                            let lines = fileCache.get(filePath);
                            if (!lines) {
                                try {
                                    if (!customOps && (await fsStat(filePath)).size > MAX_CONTEXT_FILE_BYTES) {
                                        lines = [];
                                    }
                                    else {
                                        const content = await ops.readFile(filePath);
                                        lines = content.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
                                    }
                                }
                                catch {
                                    lines = [];
                                }
                                if (fileCache.size >= MAX_CACHE_FILES) {
                                    const oldest = fileCache.keys().next().value;
                                    if (oldest !== undefined)
                                        fileCache.delete(oldest);
                                }
                                fileCache.set(filePath, lines);
                            }
                            return lines;
                        };
                        const args = ["--no-config", "--json", "--line-number", "--color=never", "--hidden"];
                        if (process.platform === "win32")
                            args.push("--crlf");
                        if (ignoreCase)
                            args.push("--ignore-case");
                        if (literal)
                            args.push("--fixed-strings");
                        if (glob)
                            args.push("--glob", glob);
                        args.push("--", pattern, searchPath);
                        const child = spawn(rgPath, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
                        const rl = createInterface({ input: child.stdout });
                        let stderr = "";
                        let matchCount = 0;
                        let matchLimitReached = false;
                        let linesTruncated = false;
                        let killedDueToLimit = false;
                        const rows = [];
                        const cleanup = () => {
                            rl.close();
                            detachAbort();
                        };
                        stopChild = (dueToLimit = false) => {
                            if (!child.killed) {
                                killedDueToLimit = dueToLimit;
                                child.kill();
                            }
                        };
                        if (aborted || signal?.aborted) {
                            stopChild();
                        }
                        child.stderr?.on("data", (chunk) => {
                            stderr += chunk.toString();
                        });
                        const formatBlock = async (filePath, lineNumber) => {
                            const relativePath = formatPath(filePath);
                            const lines = await getFileLines(filePath);
                            if (!lines.length)
                                return [{ file: relativePath, line: lineNumber, marker: ":", text: "(unable to read file)" }];
                            const block = [];
                            const start = contextValue > 0 ? Math.max(1, lineNumber - contextValue) : lineNumber;
                            const end = contextValue > 0 ? Math.min(lines.length, lineNumber + contextValue) : lineNumber;
                            for (let current = start; current <= end; current++) {
                                const lineText = lines[current - 1] ?? "";
                                const sanitized = lineText.replace(/\r/g, "");
                                const isMatchLine = current === lineNumber;
                                // Truncate long lines so grep output stays compact.
                                const { text: truncatedText, wasTruncated } = truncateLine(sanitized);
                                if (wasTruncated)
                                    linesTruncated = true;
                                block.push({ file: relativePath, line: current, marker: isMatchLine ? ":" : "-", text: truncatedText });
                            }
                            return block;
                        };
                        // Collect matches during streaming, then format them after rg exits.
                        const matches = [];
                        rl.on("line", (line) => {
                            if (!line.trim() || matchCount >= effectiveLimit)
                                return;
                            let event;
                            try {
                                event = JSON.parse(line);
                            }
                            catch {
                                return;
                            }
                            if (event.type === "match") {
                                matchCount++;
                                const filePath = event.data?.path?.text;
                                const lineNumber = event.data?.line_number;
                                const lineText = event.data?.lines?.text;
                                if (filePath && typeof lineNumber === "number")
                                    matches.push({ filePath, lineNumber, lineText });
                                if (matchCount >= effectiveLimit) {
                                    matchLimitReached = true;
                                    stopChild(true);
                                }
                            }
                        });
                        child.on("error", (error) => {
                            cleanup();
                            settle(() => reject(new Error(`Failed to run ripgrep: ${error.message}`)));
                        });
                        child.on("close", async (code) => {
                            cleanup();
                            try {
                                if (aborted) {
                                    settle(() => reject(new Error("Operation aborted")));
                                    return;
                                }
                                if (!killedDueToLimit && code !== 0 && code !== 1) {
                                    const errorMsg = stderr.trim() || `ripgrep exited with code ${code}`;
                                    settle(() => reject(new Error(errorMsg)));
                                    return;
                                }
                                if (matchCount === 0) {
                                    settle(() => resolve({ content: [{ type: "text", text: "No matches found" }], details: undefined }));
                                    return;
                                }
                                // Format matches after streaming finishes so custom readFile() backends can be async.
                                for (const match of matches) {
                                    if (contextValue === 0 && match.lineText !== undefined) {
                                        const relativePath = formatPath(match.filePath);
                                        const sanitized = match.lineText
                                            .replace(/\r\n/g, "\n")
                                            .replace(/\r/g, "")
                                            .replace(/\n$/, "");
                                        const { text: truncatedText, wasTruncated } = truncateLine(sanitized);
                                        if (wasTruncated)
                                            linesTruncated = true;
                                        rows.push({ file: relativePath, line: match.lineNumber, marker: ":", text: truncatedText });
                                    }
                                    else {
                                        const block = await formatBlock(match.filePath, match.lineNumber);
                                        rows.push(...block);
                                    }
                                }
                                // ripgrep searches files in parallel and prints them in whatever order they finish.
                                rows.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
                                const outputLines = groupMatchRows(rows);
                                const rawOutput = outputLines.join("\n");
                                // Apply byte truncation. There is no line limit here because the match limit already capped rows.
                                const truncation = truncateHead(rawOutput, { maxLines: Number.MAX_SAFE_INTEGER });
                                let output = truncation.content;
                                const details = {};
                                // Build actionable notices for truncation and match limits.
                                const notices = [];
                                if (matchLimitReached) {
                                    notices.push(`${effectiveLimit} matches limit reached. Use limit=${effectiveLimit * 2} for more, or refine pattern`);
                                    details.matchLimitReached = effectiveLimit;
                                }
                                if (truncation.truncated) {
                                    // Full raw output stays retrievable instead of vanishing at the byte cap.
                                    const fullOutputPath = spillToolOutput("pi-grep", rawOutput);
                                    details.truncation = truncation;
                                    details.fullOutputPath = fullOutputPath;
                                    notices.push(`${formatSize(DEFAULT_MAX_BYTES)} limit reached. Full output: ${fullOutputPath}`);
                                }
                                if (linesTruncated) {
                                    notices.push(`Some lines truncated to ${GREP_MAX_LINE_LENGTH} chars. Use read tool to see full lines`);
                                    details.linesTruncated = true;
                                }
                                if (notices.length > 0)
                                    output += `\n\n[${notices.join(". ")}]`;
                                settle(() => resolve({
                                    content: [{ type: "text", text: output }],
                                    details: Object.keys(details).length > 0 ? details : undefined,
                                }));
                            }
                            catch (err) {
                                settle(() => reject(err instanceof Error ? err : new Error(String(err))));
                            }
                        });
                    }
                    catch (err) {
                        settle(() => reject(err));
                    }
                })();
            });
        },
        ...grepRenderers,
    };
}
export function createGrepTool(cwd, options) {
    return wrapToolDefinition(createGrepToolDefinition(cwd, options));
}
