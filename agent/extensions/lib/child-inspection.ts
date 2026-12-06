import { statSync } from "node:fs";
import { basename, isAbsolute, resolve } from "node:path";
import { commandSegments, isCheckToolStep, shellWrittenFiles } from "./check-evidence.ts";
import { readSessionTail } from "./session-tail.ts";

export type Inspection = { changed: string[]; commands: { command: string; exit: number }[]; unsupported: string[]; unresolved?: string[]; inferred?: string[]; truncated?: boolean };
const MAX_BYTES = 4 * 1024 * 1024;

/** Only explicit first-person outcomes are claims. Unknown checks are inconclusive. */
export function auditClaims(output: unknown, commands: Inspection["commands"]): string[] {
 if (typeof output !== "string") return [];
 const rules = [
  { re: /\b(?:I|we) (?:have )?(?:ran (?:the )?tests? (?:and )?(?:they )?passed|passed (?:the )?tests?)\b/gi, kind: "check" },
  { re: /\b(?:I|we) (?:have )?(?:built|run (?:the )?(?:build|lint|typecheck))\b/gi, kind: "check" },
  { re: /\b(?:I|we) (?:have )?pushed\b/gi, kind: "push" },
  { re: /\b(?:I|we) (?:have )?committed\b/gi, kind: "commit" },
  { re: /\b(?:I|we) (?:have )?deployed\b/gi, kind: "deploy" },
 ];
 const found = new Set<string>();
 for (const rule of rules) for (const match of output.matchAll(rule.re)) {
  const prefix = output.slice(Math.max(0, match.index! - 60), match.index);
  if (/\b(?:not|never|please|if|whether|unless|should|would|could|will)\b[^.!?\n]*$/i.test(prefix)) continue;
  const relevant = commands.filter(c => rule.kind === "check" ? commandSegments(c.command).segments.some(isCheckToolStep) : rule.kind === "push" ? /(?:^|\s)git\s+push\b/i.test(c.command) : rule.kind === "commit" ? /(?:^|\s)git\s+commit\b/i.test(c.command) : /(?:^|\s)(?:(?:npm|pnpm|yarn)\s+(?:run\s+)?deploy|(?:wrangler|vercel|netlify)\s+deploy)\b/i.test(c.command));
  // Any unrecognized command may have performed verification; do not accuse.
  if (!relevant.length && commands.length) continue;
  const matching = rule.kind === "check" && /tests?/i.test(match[0]) ? relevant.filter(c => /\b(?:test|vitest|jest|mocha|pytest|rspec|ava|tap)\b/i.test(c.command)) : relevant;
  if (!matching.length && relevant.length) continue;
  if (!matching.some(c => c.exit === 0 && !commandSegments(c.command).exitMasked)) found.add(match[0]);
 }
 return [...found];
}

export function inspectTranscript(text: string, cwd: string | undefined, output: unknown): Inspection {
 const changed = new Set<string>(), unresolved = new Set<string>(), inferred = new Set<string>(), commands: Inspection["commands"] = [];
 const calls = new Map<string, any>(), background = new Map<string, string>();
 let sessionCwd = typeof cwd === "string" && isAbsolute(cwd) ? cwd : undefined;
 const add = (file: unknown, base = sessionCwd, inferredWrite = false) => {
  if (typeof file !== "string" || !file.trim() || file.includes("\0")) return;
  if (!isAbsolute(file) && !base) { unresolved.add(file); return; }
  const path = isAbsolute(file) ? resolve(file) : resolve(base!, file); changed.add(path); if (inferredWrite) inferred.add(path);
 };
 for (const line of String(text ?? "").split("\n")) {
  let entry: any; try { entry = JSON.parse(line); } catch { continue; }
  if (entry?.type === "session" && typeof entry.cwd === "string" && isAbsolute(entry.cwd)) sessionCwd = entry.cwd;
  const message = entry?.message ?? entry;
  if (message?.role === "assistant" && Array.isArray(message.content)) for (const call of message.content) if (call?.type === "toolCall" && typeof call.id === "string") calls.set(call.id, call);
  if (message?.role !== "toolResult") continue;
  const call = calls.get(message.toolCallId); calls.delete(message.toolCallId); if (!call) continue;
  const args = call.arguments ?? {}, details = message.details ?? {};
  if (call.name === "subagent" && Array.isArray(details.inspection?.changed)) for (const file of details.inspection.changed) add(file);
  if (call.name === "subagent" && Array.isArray(details.inspection?.unresolved)) for (const file of details.inspection.unresolved) unresolved.add(file);
  const exit = details.execution?.exitCode ?? details.exitCode;
  const blocked = details.blocked === true || details.execution?.blocked === true;
  if (!blocked && call.name === "bash" && typeof args.command === "string" && typeof exit === "number") commands.push({ command: args.command, exit });
  if (message.isError !== true && !message.error && (call.name === "write" || call.name === "edit")) add(details.fileMutation?.resolved ?? args.path ?? args.file_path);
  const ranBash = !blocked && call.name === "bash" && (typeof exit === "number" || details.execution?.started === true);
  const ranBg = call.name === "bg_run" && message.isError !== true && typeof details.task?.id === "string";
  if ((ranBash || ranBg) && typeof args.command === "string") {
   for (const file of shellWrittenFiles(args.command)) add(file, typeof details.execution?.cwd === "string" && isAbsolute(details.execution.cwd) ? details.execution.cwd : sessionCwd, true);
   if (ranBg) background.set(details.task.id, args.command);
  }
  const tasks = [details.task, details.providerOutcome, ...(Array.isArray(details.tasks) ? details.tasks : [])];
  for (const task of tasks) if (task && background.has(task.id) && ["completed", "failed", "killed"].includes(task.status) && typeof task.exitCode === "number") { commands.push({ command: background.get(task.id)!, exit: task.exitCode }); background.delete(task.id); }
 }
 return { changed: [...changed], commands, unsupported: auditClaims(output, commands), unresolved: [...unresolved], inferred: [...inferred] };
}

export function inspectionNote(agent: unknown, inspection: Inspection, budget = 400): string {
 const name = typeof agent === "string" ? agent.replace(/[\r\n\[\]]/g, " " ).slice(0, 20) : "worker";
 const prefix = `[Harness inspection: ${name}]`;
 const fields = [inspection.truncated ? "partial transcript" : "", `${inspection.changed.length} changed`, inspection.unresolved?.length ? `${inspection.unresolved.length} unresolved` : "", inspection.inferred?.length ? `${inspection.inferred.length} inferred` : "", ...inspection.changed.slice(0, 2).map(f => basename(f).slice(0, 30)), ...inspection.commands.slice(0, 2).map(c => `${c.command.replace(/\s+/g, " " ).slice(0, 45)} (exit ${c.exit})`), ...inspection.unsupported.slice(0, 2).map(c => `unsupported: ${JSON.stringify(c)}`)].filter(Boolean);
 let note = prefix; let usedFiles = 0, usedCommands = 0;
 for (let i = 0; i < fields.length; i++) { const field = fields[i]; if (note.length + field.length + 50 > budget) continue; note += ` · ${field}`; if (inspection.changed.slice(0,2).some(f => basename(f).slice(0,30) === field)) usedFiles++; if (field.includes(" (exit ")) usedCommands++; }
 const rest = [inspection.changed.length - usedFiles > 0 ? `+${inspection.changed.length - usedFiles} more files` : "", inspection.commands.length - usedCommands > 0 ? `+${inspection.commands.length - usedCommands} more commands` : ""].filter(Boolean).join(", " );
 if (rest && note.length + rest.length + 3 <= budget) note += ` · ${rest}`;
 return note;
}

export function inspectChild(file: string, cwd: string | undefined, output: unknown): Inspection {
 const truncated = statSync(file).size > MAX_BYTES;
 const result = inspectTranscript(readSessionTail(file, MAX_BYTES), cwd, output);
 if (truncated) { result.unsupported = []; result.truncated = true; }
 return result;
}
export function readChildTail(file: string): string { return readSessionTail(file, MAX_BYTES); }

export function inspectChildResult(event: any, cwd: string | undefined, ledger?: { change: (file: string, cwd?: string) => unknown }): any {
 if (event?.toolName !== "subagent" || event.details?.mode === "management" || !Array.isArray(event.details?.results) || event.details.results.length === 0) return;
 const combined: Inspection & { children: any[] } = { changed: [], commands: [], unsupported: [], unresolved: [], inferred: [], children: [] };
 const notes: string[] = []; const rows = event.details.results;
 const budget = Math.min(400, Math.max(35, Math.floor((1200 - Math.max(0, rows.length - 1)) / rows.length)));
 for (const [index, child] of rows.entries()) {
  try {
   const rawCwd = child?.cwd ?? child?.worktreePath ?? event.input?.tasks?.[index]?.cwd ?? event.input?.cwd;
   const childCwd = typeof rawCwd === "string" && isAbsolute(rawCwd) ? rawCwd : undefined;
   const recovered = Array.isArray(child?.timeoutRecovery?.changedFiles) ? child.timeoutRecovery.changedFiles : [];
   const result = child?.sessionFile ? inspectChild(child.sessionFile, childCwd, child.finalOutput) : {changed: [], commands: [], unsupported: [], unresolved: [], inferred: []};
   for (const file of recovered) if (typeof file === "string" && file && !file.includes("\0")) { if (isAbsolute(file)) result.changed.push(resolve(file)); else if (childCwd) result.changed.push(resolve(childCwd,file)); else result.unresolved!.push(file); }
   result.changed = [...new Set(result.changed)];
   for (const file of result.changed) if (!combined.changed.includes(file)) { combined.changed.push(file); ledger?.change(file, cwd); }
   combined.commands.push(...result.commands); combined.unsupported.push(...result.unsupported); combined.unresolved!.push(...result.unresolved ?? []); combined.inferred!.push(...result.inferred ?? []);
   combined.children.push({agent: child?.agent, ...result, ...(!child?.sessionFile ? {error: "child transcript unavailable"} : {})});
   notes.push(child?.sessionFile ? inspectionNote(child.agent, result, budget) : `[Harness inspection: ${String(child?.agent ?? "worker").slice(0,20)}] inspection could not run: child transcript unavailable.`);
  } catch (error) {
   const reason = error instanceof Error ? error.message : String(error);
   combined.children.push({agent: child?.agent, error: reason});
   notes.push(`[Harness inspection: ${String(child?.agent ?? "worker").slice(0,20)}] inspection could not run: ${reason.replace(/\s+/g, " " ).slice(0, 100)}.`);
  }
 }
 const selected: string[] = []; let length = 0;
 for (const note of notes) { if (length + note.length + 40 > 1200) break; selected.push(note); length += note.length + 1; }
 if (selected.length < notes.length) selected.push(`+${notes.length - selected.length} more child inspections in details`);
 return { content: [...(Array.isArray(event.content) ? event.content : []), { type: "text", text: selected.join("\n") }], details: { ...event.details, inspection: combined } };
}
