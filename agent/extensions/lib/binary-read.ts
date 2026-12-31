/** A readable view of a file the read tool would otherwise dump as garbage.
 *
 * The native read tool decodes every non-image file as UTF-8. Pointed at a PDF, a Word or Excel
 * file, a zip, a database or a video, it returns tens of kilobytes of replacement characters that
 * waste the context and leave a weaker model guessing. This module recognizes such files from their
 * first bytes and returns what a person would see when opening them: the text of a PDF (by page),
 * the structure and text of an Office file, the entries of an archive, the schema of a SQLite
 * database, the streams of an audio or video file, and for anything else a plain statement of what it
 * is and which tool looks at it. Everything is bounded and read-only. */
import { stat, type FileHandle } from "node:fs/promises";
import { type BigIntStats } from "node:fs";
import { withRegularReadFile } from "@yunuspi/agent-core/node";
import path from "node:path";
import { run, probe } from "./media-process.ts";
import { officeKindForPath, readOffice, readOfficeBuffer } from "./office-read.ts";
import { listZipEntries, ZIP_LIMITS, type ZipEntry } from "./office-zip.ts";
import { openLegacyOffice, isLegacyOffice } from "./office-render.ts";

export type BinaryKind = "pdf" | "office" | "legacy" | "zip" | "archive" | "sqlite" | "media" | "font" | "executable" | "other";
export type BinaryView = { kind: BinaryKind; label: string; text: string; opened: boolean; facts: Record<string, unknown> };

/** True when the first bytes are not text: a NUL byte, or many control characters. UTF-16 and UTF-8 byte-order marks mean text. */
export function looksBinary(head: Buffer): boolean {
  if (!head.length) return false;
  if ((head[0] === 0xff && head[1] === 0xfe) || (head[0] === 0xfe && head[1] === 0xff) || (head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf)) return false;
  let control = 0;
  for (const byte of head) { if (byte === 0) return true; if (byte < 9 || (byte > 13 && byte < 32 && byte !== 27)) control++; }
  return control / head.length > 0.1;
}

const hex = (head: Buffer, count = 24) => [...head.subarray(0, count)].map(byte => byte.toString(16).padStart(2, "0")).join(" ");
const size = (bytes: number) => bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)} MB` : bytes >= 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${bytes} bytes`;
const ascii = (head: Buffer, from: number, to: number) => head.toString("latin1", from, to);

export function sniffKind(head: Buffer, file: string): { kind: BinaryKind; label: string } {
  const extension = path.extname(file).toLowerCase();
  if (ascii(head, 0, 5) === "%PDF-") return { kind: "pdf", label: "PDF document" };
  if (head[0] === 0x50 && head[1] === 0x4b && (head[2] === 0x03 || head[2] === 0x05)) return officeKindForPath(file) ? { kind: "office", label: `${extension.slice(1).toUpperCase()} document` } : { kind: "zip", label: "ZIP archive" };
  if (ascii(head, 0, 5) === "{\\rtf") return { kind: "legacy", label: "Rich Text Format document" };
  if (head[0] === 0xd0 && head[1] === 0xcf && head[2] === 0x11 && head[3] === 0xe0 && head[4] === 0xa1 && head[5] === 0xb1) {
    const label = /^\.(?:doc|dot)$/.test(extension) ? "Word 97-2003 document" : /^\.(?:xls|xlt)$/.test(extension) ? "Excel 97-2003 workbook" : /^\.(?:ppt|pps|pot)$/.test(extension) ? "PowerPoint 97-2003 presentation" : "legacy Microsoft compound file";
    return { kind: isLegacyOffice(file) ? "legacy" : "other", label };
  }
  if (ascii(head, 0, 15) === "SQLite format 3") return { kind: "sqlite", label: "SQLite database" };
  if (head[0] === 0x1f && head[1] === 0x8b) return { kind: "archive", label: "gzip-compressed data" };
  if (ascii(head, 0, 6) === "7z\xbc\xaf\x27\x1c" || ascii(head, 0, 4) === "Rar!" || ascii(head, 257, 262) === "ustar" || (head[0] === 0x42 && head[1] === 0x5a && head[2] === 0x68) || (head[0] === 0xfd && ascii(head, 1, 5) === "7zXZ")) return { kind: "archive", label: "compressed archive" };
  if (ascii(head, 4, 8) === "ftyp" || (ascii(head, 0, 4) === "RIFF" && /^(?:WAVE|AVI )$/.test(ascii(head, 8, 12))) || ascii(head, 0, 3) === "ID3" || (head[0] === 0xff && (head[1] & 0xe0) === 0xe0) || ascii(head, 0, 4) === "OggS" || ascii(head, 0, 4) === "fLaC" || (head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3)) return { kind: "media", label: "audio or video file" };
  if (ascii(head, 0, 4) === "wOFF" || ascii(head, 0, 4) === "wOF2" || ascii(head, 0, 4) === "OTTO" || (head[0] === 0 && head[1] === 1 && head[2] === 0 && head[3] === 0)) return { kind: "font", label: "font file" };
  if ((head[0] === 0x7f && ascii(head, 1, 4) === "ELF") || (head[0] === 0x4d && head[1] === 0x5a) || (head[0] === 0xcf && head[1] === 0xfa)) return { kind: "executable", label: "executable program" };
  return { kind: "other", label: "binary data" };
}

async function pdfView(file: string, offset: number | undefined, maxChars: number, signal?: AbortSignal): Promise<Pick<BinaryView, "text" | "opened" | "facts">> {
  const facts: Record<string, unknown> = {};
  let pages = 0;
  try {
    const info = (await run("pdfinfo", [file], signal, 20_000)).stdout;
    pages = Number(/^Pages:\s+(\d+)/m.exec(info)?.[1] ?? 0); facts.pages = pages || undefined;
    const title = /^Title:\s+(.+)$/m.exec(info)?.[1]?.trim(); if (title) facts.title = title;
    if (/^Encrypted:\s+yes/m.test(info)) { facts.encrypted = true; return { text: "The PDF is encrypted; its text cannot be extracted without the password.", opened: false, facts }; }
  } catch (error: any) {
    if (/not installed|ENOENT|not found/i.test(String(error?.message))) return { text: "pdftotext/pdfinfo (poppler-utils) is not installed, so the PDF text cannot be extracted here. Install poppler-utils, or render pages to images with another tool and look at them.", opened: false, facts };
    return { text: `The PDF could not be opened (${String(error?.message ?? error).slice(0, 160)}); it may be damaged or truncated. deliverable_check reports the exact problem.`, opened: false, facts };
  }
  const first = Math.min(Math.max(Math.floor(offset ?? 1), 1), Math.max(pages, 1));
  const last = Math.min(first + 24, pages || first + 24);
  let raw = "";
  try { raw = (await run("pdftotext", ["-layout", "-f", String(first), "-l", String(last), file, "-"], signal, 45_000)).stdout; }
  catch (error: any) { return { text: `Text extraction failed (${String(error?.message ?? error).slice(0, 160)}).`, opened: false, facts }; }
  const chunks = raw.split("\f"); if (chunks.length && !chunks[chunks.length - 1].trim()) chunks.pop();
  let out = "", shown = 0;
  for (const [index, chunk] of chunks.entries()) {
    const body = chunk.replace(/[ \t]+$/gm, "").replace(/\n{4,}/g, "\n\n\n").trim();
    const block = `--- page ${first + index} ---\n${body}\n\n`;
    if (shown > 0 && out.length + block.length > maxChars) break;
    out += block.length > maxChars ? `${block.slice(0, maxChars)}\n[page text cut at ${maxChars} characters]\n\n` : block; shown++;
  }
  const lastShown = first + shown - 1;
  facts.shownPages = shown ? `${first}-${lastShown}` : undefined;
  const empty = chunks.slice(0, shown).flatMap((chunk, index) => chunk.trim() ? [] : [first + index]);
  if (empty.length) {
    facts.pagesWithoutText = empty;
    if (empty.length === shown) facts.textLayer = false;
    const where = empty.length === 1 ? `page ${empty[0]}` : `pages ${empty.join(", ")}`;
    out += `No text layer found by pdftotext on ${where}. These pages may be blank or contain scanned images. Render and inspect them with render_see or run OCR (tesseract) before relying on this extract. Check uncertain readings against the page image.\n`;
  }
  const more = pages && lastShown < pages ? `[Pages ${first}-${lastShown} of ${pages} shown. Use offset=${lastShown + 1} to continue from page ${lastShown + 1}.]` : pages ? `[All ${pages} pages shown.]` : "";
  return { text: `${out.trimEnd()}\n\n${more}`.trimEnd(), opened: true, facts };
}

async function sqliteView(file: string, signal?: AbortSignal): Promise<Pick<BinaryView, "text" | "opened" | "facts">> {
  try {
    const schema = (await run("sqlite3", ["-readonly", "-batch", file, ".schema"], signal, 15_000)).stdout.trim();
    return { text: `Schema:\n${schema.slice(0, 6000)}${schema.length > 6000 ? "\n[schema cut]" : ""}\n\nQuery it with sqlite_probe (tables, schema, describe, query; read-only) rather than shell snippets.`, opened: true, facts: { schemaChars: schema.length } };
  } catch { return { text: `Use sqlite_probe (tables, schema, describe, query; read-only) to inspect it; the sqlite3 command was not usable here.`, opened: false, facts: {} }; }
}

async function mediaView(file: string, signal?: AbortSignal): Promise<Pick<BinaryView, "text" | "opened" | "facts">> {
  try {
    const info = await probe(file, signal), format = info.format ?? {};
    const streams = (info.streams ?? []).map((stream: any) => stream.codec_type === "video" ? `video ${stream.codec_name} ${stream.width}x${stream.height}${stream.pix_fmt ? ` ${stream.pix_fmt}` : ""}` : stream.codec_type === "audio" ? `audio ${stream.codec_name}${stream.sample_rate ? ` ${stream.sample_rate} Hz` : ""}${stream.channels ? ` ${stream.channels} ch` : ""}` : `${stream.codec_type} ${stream.codec_name ?? ""}`.trim());
    const duration = Number(format.duration);
    return { text: `Container ${format.format_name ?? "unknown"}${Number.isFinite(duration) ? `, ${duration.toFixed(2)} s` : ""}. Streams: ${streams.join("; ") || "none"}.\nLook at it with media_info, audio_analyze, video_frames or deliverable_check; the bytes themselves are not readable.`, opened: true, facts: { duration: Number.isFinite(duration) ? duration : undefined, streams: streams.length } };
  } catch { return { text: "ffprobe could not read it (missing, or the file is damaged). deliverable_check reports what is wrong; audio_analyze, video_frames and media_info look at working files.", opened: false, facts: {} }; }
}

function zipView(directory: ZipEntry[]): Pick<BinaryView, "text" | "opened" | "facts"> {
  const entries = directory.filter(entry => !entry.directory);
  const rows = entries.slice(0, 60).map(entry => `${entry.name} (${size(entry.size)})`);
  return { text: `${entries.length} files:\n${rows.join("\n")}${entries.length > rows.length ? `\n… ${entries.length - rows.length} more` : ""}\nList members with unzip -l or tar -tf and read one member with unzip -p or tar -xOf. To extract, use a new folder (unzip -d <new folder> file.zip), never the folder it came from.`, opened: true, facts: { entries: entries.length } };
}

type BinaryOptions = { offset?: number; maxChars?: number; signal?: AbortSignal };
const READ_CHUNK = 1024 * 1024;

async function readKnownBytes(file: FileHandle, bytes: Buffer, alreadyRead: number, fileOffset: number, signal?: AbortSignal) {
  let position = alreadyRead;
  while (position < bytes.length) {
    signal?.throwIfAborted();
    const { bytesRead } = await file.read(bytes, position, Math.min(READ_CHUNK, bytes.length - position), fileOffset + position);
    if (!bytesRead) throw new Error("File changed during binary inspection");
    position += bytesRead;
  }
}

function sameRevision(before: BigIntStats, after: BigIntStats): boolean {
  return before.dev === after.dev && before.ino === after.ino && before.size === after.size &&
    before.mtimeNs === after.mtimeNs && before.ctimeNs === after.ctimeNs;
}

export function describeBinary(file: string, options?: BinaryOptions): Promise<BinaryView>;
export function describeBinary(file: string, options: BinaryOptions & { onlyIfBinary: true }): Promise<BinaryView | undefined>;
export function describeBinary(file: string, options: BinaryOptions & { onlyIfBinary?: boolean } = {}): Promise<BinaryView | undefined> {
  return withRegularReadFile(file, options.signal, async (handle, stats) => {
    const bytes = Number(stats.size);
    const head = Buffer.allocUnsafe(Math.min(8192, bytes));
    await readKnownBytes(handle, head, 0, 0, options.signal);
    const { kind, label } = sniffKind(head, file);
    if (options.onlyIfBinary && !looksBinary(head) && !["pdf", "sqlite", "legacy"].includes(kind)) return;
    const assertCurrent = async () => {
      options.signal?.throwIfAborted();
      if (!sameRevision(stats, await stat(file, { bigint: true }))) throw new Error("File changed during binary inspection");
      options.signal?.throwIfAborted();
    };
    // Path-based external readers must observe the current named revision.
    // A stable descriptor provides the actual bytes for in-process readers.
    await assertCurrent();
    const readRange = async (offset: number, length: number) => {
      if (offset + length <= head.length) return head.subarray(offset, offset + length);
      const data = Buffer.allocUnsafe(length);
      const read = offset < head.length ? head.copy(data, 0, offset) : 0;
      await readKnownBytes(handle, data, read, offset, options.signal);
      await assertCurrent();
      return data;
    };
    const view = await renderBinary(file, options, head, { kind, label, bytes }, readRange);
    await assertCurrent();
    return view;
  });
}

async function renderBinary(file: string, options: BinaryOptions, head: Buffer,
  { kind, label, bytes }: { kind: BinaryKind; label: string; bytes: number },
  readRange: (offset: number, length: number) => Promise<Buffer>): Promise<BinaryView> {
  const maxChars = Math.min(Math.max(options.maxChars ?? 18000, 2000), 40000);
  let part: Pick<BinaryView, "text" | "opened" | "facts">;
  if (kind === "pdf") part = await pdfView(file, options.offset, maxChars, options.signal);
  else if (kind === "office") {
    try {
      if (bytes > ZIP_LIMITS.maxFileBytes) throw new Error(`Archive exceeds ${ZIP_LIMITS.maxFileBytes / 1048576} MiB`);
      const read = readOfficeBuffer(file, await readRange(0, bytes), { maxChars: Math.min(maxChars, 20000) });
      const errors = read.findings.filter(finding => finding.severity === "error").slice(0, 3).map(finding => `- ${finding.message}`);
      part = { text: `${read.text}${read.truncated ? "\n[Text cut. office_doc read with maxChars (up to 60000) or sheet shows more.]" : ""}${errors.length ? `\n\nProblems found while opening it:\n${errors.join("\n")}` : ""}\n\nFor structure, formulas, slide notes and every finding use office_doc read or verify.`, opened: true, facts: { words: read.words, findings: read.findings.length } };
    } catch (error: any) { part = { text: `Could not open it as a document (${String(error?.message ?? error).slice(0, 160)}). deliverable_check reports what is wrong with it.`, opened: false, facts: {} }; }
  }
  else if (kind === "legacy") {
    try {
      const converted = await openLegacyOffice(file, { signal: options.signal });
      try {
        const read = readOffice(converted.path, { maxChars: Math.min(maxChars, 20000) });
        part = { text: `${read.text}${read.truncated ? "\n[Text cut. office_doc read with maxChars (up to 60000) or sheet shows more.]" : ""}\n\nThis is the content of a LibreOffice conversion to ${converted.kind.toUpperCase()}; the original is unchanged. To edit it, run office_doc convert with to:"${converted.kind}" and work on the copy.`, opened: true, facts: { convertedTo: converted.kind } };
      } finally { converted.cleanup(); }
    } catch (error: any) { part = { text: `This is a legacy format that needs LibreOffice to read (${String(error?.message ?? error).slice(0, 200)}). Where LibreOffice is installed, office_doc read or office_doc convert (to docx, xlsx or pptx) opens it.`, opened: false, facts: {} }; }
  }
  else if (kind === "zip") {
    try { part = zipView(await listZipEntries(bytes, readRange)); }
    catch (error: any) { part = { text: `Not a readable ZIP (${String(error?.message ?? error).slice(0, 140)}).`, opened: false, facts: {} }; }
  }
  else if (kind === "sqlite") part = await sqliteView(file, options.signal);
  else if (kind === "media") part = await mediaView(file, options.signal);
  else {
    const extra = kind === "archive" ? "List ZIP and TAR (also gzip, bzip2, xz) members with unzip -l or tar -tf without extracting; for 7z and RAR use 7z l. Extract into a new folder." : kind === "font" ? "Use fc-scan or fonts tooling to inspect glyphs and metrics." : kind === "executable" ? "Inspect with file, ldd or strings through bash if that is really needed." : "Use file, xxd -l 256 or strings through bash if the bytes matter.";
    part = { text: `${extra}\nFirst bytes: ${hex(head)}`, opened: false, facts: {} };
  }
  return { kind, label, text: `[read: ${label}, not text] ${path.basename(file)} (${size(bytes)})\nThe file is binary, so it is shown as what it contains instead of raw bytes.\n\n${part.text}`, opened: part.opened, facts: { kind, label, bytes, ...part.facts } };
}
