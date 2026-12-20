import { redactExportEntry } from "./export-redaction.js";
import { writeSessionExport } from "./export-file.js";
import { resolvePath } from "../utils/paths.js";
import { CURRENT_SESSION_VERSION } from "./session-manager.js";
import { collectAuxiliaryModelUsage } from "./session-accounting.js";

// JSONL retains sanitized accounting receipts for cost reconciliation.
const jsonLine = entry => JSON.stringify(redactExportEntry(entry, { includeAccounting: true })) + "\n";

/** Write the current session branch and optional trailing export-only entries as JSONL. */
export function exportSessionToJsonl(sessionManager, outputPath, createTrailingEntries) {
    const filePath = resolvePath(outputPath ?? `session-${new Date().toISOString().replace(/[:.]/g, "-")}.jsonl`, process.cwd());
    return writeSessionExport(filePath, sessionLines(sessionManager, createTrailingEntries), sessionManager.getSessionFile?.());
}

function* sessionLines(sessionManager, createTrailingEntries) {
    const timestamp = new Date().toISOString();
    const header = {
        type: "session",
        version: CURRENT_SESSION_VERSION,
        id: sessionManager.getSessionId(),
        timestamp,
        cwd: sessionManager.getCwd(),
    };
    yield jsonLine(header);
    let parentId = null;
    const branch = sessionManager.getBranch();
    for (const entry of branch) {
        yield jsonLine({ ...entry, parentId });
        parentId = entry.id;
    }
    const receipts = sessionManager.getBranchAccountingEntries?.(branch) ?? [];
    const { rows, coveredSummaries } = collectAuxiliaryModelUsage(receipts.length ? branch.concat(receipts) : branch);
    const retained = new Set(rows.filter(row => row.accountingOnly).map(row => JSON.stringify([row.owner, row.id])));
    for (const receipt of receipts) {
        if (retained.has(JSON.stringify([receipt.data?.owner, receipt.data?.id]))) {
            yield jsonLine({ ...receipt, parentId });
        }
    }
    // Summary text is redacted. Preserve the safely projected aggregate in
    // exports when an older or interrupted transcript lacks its linked bills.
    for (const entry of branch) {
        if ((entry.type !== "compaction" && entry.type !== "branch_summary") || entry.fromHook || !entry.usage?.summaryReceiptIds || coveredSummaries.has(entry)) continue;
        yield jsonLine({
            id: `summary-usage-${entry.id}`, parentId, timestamp: entry.timestamp,
            type: "custom", customType: "auxiliary-model-usage-v1", accountingOnly: true,
            data: { id: `summary-usage-${entry.id}`, owner: entry.type === "compaction" ? "compaction" : "branch-summary",
                status: "completed", provider: entry.usage.cost?.provider, model: entry.usage.cost?.model, usage: entry.usage },
        });
    }
    for (const entry of createTrailingEntries?.(parentId, timestamp) ?? []) {
        yield jsonLine(entry);
    }
}
