/**
 * The transport the machine's local CLI tools share. `yunuschrome` and `yunskills` are
 * stand-alone launchers that answer one JSON request on stdin with one JSON envelope on
 * stdout (`{ok, text, code, error, data, image?}`), so launcher lookup and the subprocess
 * bounds live here and both adapters behave the same.
 */
import { spawn } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const MAX_OUTPUT = 2 * 1024 * 1024;
const MAX_STDERR = 2048;
export const LOCAL_CLI_TIMEOUT_MS = 150_000;

/** Find a launcher by `<NAME>_BIN` override, else PATH, else ~/.local/bin. */
export function findLocalLauncher(name: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const executable = (file: string) => { try { accessSync(file, constants.X_OK); return statSync(file).isFile(); } catch { return false; } };
  // An explicit override is authoritative: a broken value disables the tool instead of silently
  // running some other launcher from PATH.
  const override = env[`${name.toUpperCase()}_BIN`];
  if (override !== undefined) return executable(override) ? override : undefined;
  const candidates = [...(env.PATH ?? '').split(path.delimiter).filter(Boolean).map(dir => path.join(dir, name)), path.join(os.homedir(), '.local', 'bin', name)];
  return candidates.find(executable);
}

export interface LocalCliReply {
  ok: boolean;
  text?: string;
  code?: string;
  error?: string;
  data?: unknown;
  image?: { path?: unknown; mime?: unknown };
}

/**
 * One `launcher call` round trip. Resolves to the launcher's envelope; every transport
 * failure throws an Error whose message starts with `label`, so a caller's result says
 * which tool failed. The caller bounds the request itself.
 */
export async function callLocalCli(launcher: string, params: Record<string, unknown>, options: { label: string; signal?: AbortSignal; timeout?: number }): Promise<LocalCliReply> {
  const { label, signal, timeout = LOCAL_CLI_TIMEOUT_MS } = options;
  if (signal?.aborted) throw new Error(`${label}: aborted.`);
  return new Promise<LocalCliReply>((resolve, reject) => {
    const child = spawn(launcher, ['call'], { stdio: ['pipe', 'pipe', 'pipe'] });
    let chunks: Buffer[] = [], size = 0, stderr = '', finished = false;
    const finish = (error?: Error, value?: unknown) => {
      if (finished) return; finished = true; clearTimeout(timer); signal?.removeEventListener('abort', abort);
      if (error) { child.kill('SIGKILL'); reject(error); } else resolve(value as LocalCliReply);
    };
    const abort = () => finish(new Error(`${label}: aborted.`));
    const timer = setTimeout(() => finish(new Error(`${label}: timed out.`)), timeout);
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    child.on('error', error => finish(error));
    // A launcher that rejects the request exits before reading stdin; that EPIPE must not hide its
    // diagnostic, which arrives on stderr just before close.
    child.stdin.on('error', (error: NodeJS.ErrnoException) => { if (error.code !== 'EPIPE') finish(error); });
    child.stdin.end(JSON.stringify(params));
    child.stdout.on('data', (chunk: Buffer) => { size += chunk.length; if (size > MAX_OUTPUT) finish(new Error(`${label}: output exceeds 2 MB.`)); else chunks.push(chunk); });
    // Usage errors (exit 2) explain themselves only here; keep the tail within 2 KB.
    child.stderr.on('data', (chunk: Buffer) => { stderr = (stderr + chunk.toString('utf8')).slice(-MAX_STDERR); });
    child.on('close', code => {
      if (finished) return;
      try {
        const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!value || typeof value !== 'object' || typeof value.ok !== 'boolean' || (code !== 0 && code !== 1)) throw new Error('invalid response');
        finish(undefined, value);
      } catch {
        const diagnostic = stderr.trim().slice(-MAX_STDERR);
        finish(new Error(diagnostic ? `${label}: ${diagnostic}` : code === 2 ? `${label}: the launcher rejected the request.` : `${label}: invalid response from launcher.`));
      }
    });
  });
}
