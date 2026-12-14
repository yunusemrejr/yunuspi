import fs from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { canonicalMutationPath, containsPath, selfMutationDenial } from "./self-mutation-guard.ts";
import { hasProtocolPrefix } from "./path-safety.ts";

// Container-only demuxers: no playlists, concat scripts or remote protocols.
export const INPUT_FLAGS = ["-protocol_whitelist", "file", "-format_whitelist", "mov,matroska,webm,avi,wav,mp3,flac,ogg,aac,aiff,flv,mpeg,mpegts"];
export const FFMPEG_FLAGS = ["-hide_banner", "-nostdin", "-n", "-threads", "2", "-filter_threads", "1", "-filter_complex_threads", "1"];

export function number(value: unknown, fallback: number, min: number, max: number, name: string): number {
  const n = value === undefined ? fallback : value;
  if (typeof n !== "number" || !Number.isFinite(n) || n < min || n > max) throw new Error(`${name} must be ${min}..${max}`);
  return n;
}
export function integer(value: unknown, fallback: number, min: number, max: number, name: string): number {
  const n = number(value, fallback, min, max, name);
  if (!Number.isInteger(n)) throw new Error(`${name} must be an integer`);
  return n;
}
/** `field` names the argument in the error, so a model that left it out knows which one to send. */
export function textPath(value: unknown, field?: string): string {
  if (value === undefined || value === null || value === "") throw new Error(field ? `${field} is required: a local file path` : "A file path is required here");
  if (typeof value !== "string" || value.length > 4096 || /[\x00-\x1f]/.test(value) || hasProtocolPrefix(value)) throw new Error(`${field ? `${field}: use` : "Use"} a local filesystem path, not a URL or protocol`);
  return value;
}
export async function inputFile(value: unknown, cwd: string, field?: string): Promise<string> {
  const file = canonicalMutationPath(textPath(value, field), cwd);
  const stat = await fs.stat(file);
  if (!stat.isFile()) throw new Error("Input must be a regular local file");
  return file;
}
/** The folder a caller named for a tool's artifacts: outputDir, otherwise a `dir`
 * other than the workspace root. A `dir` that is the root keeps the default place. */
export async function namedOutput(params: { outputDir?: unknown; dir?: unknown }, cwd: string): Promise<unknown> {
  if (params.outputDir !== undefined || params.dir === undefined) return params.outputDir;
  const root = await fs.realpath(cwd);
  return canonicalMutationPath(textPath(params.dir), root) === root ? undefined : params.dir;
}
export async function outputFolder(value: unknown, cwd: string): Promise<string> {
  const root = await fs.realpath(cwd);
  const parent = canonicalMutationPath(textPath(value ?? "."), root);
  if (!containsPath(root, parent)) throw new Error("Output directory must be inside the current workspace");
  const output = path.join(parent, `media-${randomBytes(8).toString("hex")}`);
  const denial = selfMutationDenial(output, root);
  if (denial) throw new Error(denial);
  // Agents name a fresh folder (out/takes, audio) as often as an existing one;
  // refusing it cost a retry turn per tool. The path is already confined.
  await fs.mkdir(parent, { recursive: true, mode: 0o700 });
  if (!(await fs.stat(parent)).isDirectory()) throw new Error("Output directory must be a directory");
  // Unique directory and no-overwrite FFmpeg semantics preserve all source files.
  await fs.mkdir(output, { mode: 0o700 });
  return output;
}
export async function run(binary: string, args: string[], signal?: AbortSignal, timeout = 120000) {
  signal?.throwIfAborted();
  try {
    // execFile's abort callback can run before close. Wait for the child and
    // its stdio to close before callers remove output or release worker slots.
    const result = await new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
      let failure: any, stdout = '', stderr = '';
      const child = execFile(binary, args, { encoding: "utf8", signal, timeout, killSignal: "SIGKILL", maxBuffer: 2 * 1024 * 1024, env: { ...process.env, AV_LOG_FORCE_NOCOLOR: "1" } }, (error, out, err) => {
        failure = error; stdout = out; stderr = err;
      });
      child.once('close', () => failure ? reject(failure) : resolve({ stdout, stderr }));
    });
    return { stdout: result.stdout, stderr: result.stderr };
  } catch (error: any) {
    if (signal?.aborted) throw new Error("Media operation cancelled");
    if (error.code === "ENOENT") throw new Error(`${binary} is not installed or not on PATH`);
    if (error.killed || error.signal || error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") throw new Error(`${binary} exceeded its time/output bound`);
    throw new Error(`${binary} failed: ${String(error.stderr || error.message).slice(-3000)}`);
  }
}
/** Cancel siblings on the first failure, preserve its cause, and settle all
 * writers before the caller removes their output directory. */
export async function mediaMap<T, R>(items: readonly T[], work: (item: T, index: number, signal: AbortSignal) => Promise<R>, signal?: AbortSignal, concurrency = 4): Promise<R[]> {
  integer(concurrency, 4, 1, 4, 'concurrency');
  signal?.throwIfAborted();
  const stop = new AbortController();
  const active = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal;
  const results = new Array<R>(items.length);
  let next = 0, failed = false, failure: unknown;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (!failed && next < items.length) {
      const index = next++;
      try { active.throwIfAborted(); results[index] = await work(items[index], index, active); }
      catch (error) {
        if (!failed) { failed = true; failure = error; stop.abort(error); }
      }
    }
  });
  await Promise.all(workers);
  if (failed) throw failure;
  signal?.throwIfAborted();
  return results;
}
export async function probe(file: string, signal?: AbortSignal): Promise<any> {
  const { stdout } = await run("ffprobe", ["-v", "error", ...INPUT_FLAGS, "-show_entries", "format=format_name,duration,start_time,size,bit_rate:stream=index,codec_type,codec_name,width,height,pix_fmt,sample_aspect_ratio,display_aspect_ratio,r_frame_rate,avg_frame_rate,time_base,start_time,duration,sample_rate,channels,channel_layout,color_space,color_transfer,color_primaries:stream_disposition=attached_pic:stream_side_data=rotation", "-of", "json", file], signal, 20000);
  return JSON.parse(stdout);
}
export function requireStream(info: any, type: string) {
  const stream = info.streams?.find((s: any) => s.codec_type === type && !s.disposition?.attached_pic);
  if (!stream) throw new Error(`Input has no ${type} stream`);
  return stream;
}
export function windowParams(params: any) {
  return { start: number(params.start, 0, 0, 86400, "start"), duration: number(params.duration, 30, 0.05, 600, "duration") };
}
export function inputArgs(file: string, start: number) { return [...INPUT_FLAGS, "-ss", String(start), "-i", file]; }
export async function produced(file: string) {
  const stat = await fs.stat(file);
  if (!stat.isFile() || !stat.size) throw new Error("Renderer produced no media");
  return { path: file, bytes: stat.size };
}
