import { closeSync, fstatSync, openSync, readSync } from "node:fs";

/**
 * The last `maxBytes` of a JSONL session log, beginning at a record boundary: a record cut in
 * half by the byte limit is dropped. Throws when the file cannot be opened or is not a regular file.
 */
export function readSessionTail(file: string, maxBytes: number): string {
	const fd = openSync(file, "r");
	try {
		const stat = fstatSync(fd);
		if (!stat.isFile()) throw new Error("the path is not a regular file");
		const length = Math.min(stat.size, Math.max(0, Math.floor(maxBytes)));
		if (length === 0) return "";
		const buffer = Buffer.alloc(length);
		const count = readSync(fd, buffer, 0, length, stat.size - length);
		const text = buffer.subarray(0, count).toString("utf8");
		if (stat.size === length) return text;
		const newline = text.indexOf("\n");
		return newline >= 0 ? text.slice(newline + 1) : "";
	} finally {
		closeSync(fd);
	}
}
