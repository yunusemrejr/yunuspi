import { closeSync, fsyncSync, openSync } from "node:fs";
/**
 * Persist a directory entry after a file in it was created or renamed.
 *
 * Windows has no equivalent: flushing needs a handle with write access, a
 * directory cannot be opened with one, and fsync fails with EPERM. NTFS
 * journals the entry itself, so there is nothing to do there.
 */
export function syncDirectory(path) {
    if (process.platform === "win32") return;
    const fd = openSync(path, "r");
    try {
        fsyncSync(fd);
    }
    finally {
        // fsync is the commit point: a close error after it must not undo the write.
        try { closeSync(fd); }
        catch (error) { console.warn(`Directory close failed: ${error.message}`); }
    }
}
