import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

/** Replace exports atomically, privately, without truncating the source session. */
export function writeSessionExport(outputPath, contents, sourcePath) {
    const target = resolve(outputPath);
    const canonical = path => existsSync(path) ? realpathSync(path) : resolve(path);
    if (sourcePath && canonical(target) === canonical(sourcePath)) {
        throw new Error("Export output must not overwrite the source session");
    }
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    const temporaryDir = mkdtempSync(join(dirname(target), ".session-export-"));
    try {
        const temporaryFile = join(temporaryDir, "export");
        const fd = openSync(temporaryFile, "wx", 0o600);
        try {
            if (typeof contents === "string") writeFileSync(fd, contents);
            else writeChunks(fd, contents);
        } finally {
            closeSync(fd);
        }
        renameSync(temporaryFile, target);
    } finally {
        rmSync(temporaryDir, { recursive: true, force: true });
    }
    return target;
}

function writeChunks(fd, chunks) {
    let pending = "";
    for (const chunk of chunks) {
        pending += chunk;
        if (pending.length < 64 * 1024) continue;
        // Keep a trailing high surrogate for its low half in the next chunk.
        const last = pending.charCodeAt(pending.length - 1);
        const end = last >= 0xd800 && last <= 0xdbff ? pending.length - 1 : pending.length;
        writeFileSync(fd, pending.slice(0, end));
        pending = pending.slice(end);
    }
    if (pending) writeFileSync(fd, pending);
}
