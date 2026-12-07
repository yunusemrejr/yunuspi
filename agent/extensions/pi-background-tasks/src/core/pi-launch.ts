import { readFileSync, realpathSync, statSync } from 'node:fs';
import type { Stats } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, extname, isAbsolute, join, relative, sep, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import { errorText } from "../../../lib/basics.ts";

export interface PiLaunchSpec {
  readonly executable: string;
  readonly argvPrefix: readonly string[];
  readonly kind: 'path' | 'package-node-cli';
}

export interface PiLaunchDependencies {
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly execPath?: string;
  readonly resolvePackageJson?: (specifier: string) => string;
  readonly readFile?: (path: string) => string | Buffer;
  readonly realpath?: (path: string) => string;
  readonly stat?: (path: string) => Pick<Stats, 'isFile'>;
}

export class PiLaunchResolutionError extends Error {
  readonly code = 'pi_executable_resolution_failed';

  constructor(message: string) {
    super(`pi_executable_resolution_failed: ${message}`);
    this.name = 'PiLaunchResolutionError';
  }
}

const PI_PACKAGE_NAME = '@yunuspi/coding-agent';
const PI_PACKAGE_MANIFEST = `${PI_PACKAGE_NAME}/package.json`;

interface JsonRecord {
  readonly [key: string]: unknown;
}

function defaultResolvePackageJson(specifier: string): string {
  const requireForPi = createRequire(import.meta.url);
  try {
    return requireForPi.resolve(specifier);
  } catch (manifestError) {
    if (specifier !== PI_PACKAGE_MANIFEST) throw manifestError;
    let packageEntry: string;
    try {
      packageEntry = fileURLToPath(import.meta.resolve(PI_PACKAGE_NAME));
    } catch (entryError) {
      throw new Error(
        `${errorText(manifestError)}; package entry resolve failed: ${errorText(entryError)}`,
      );
    }
    const diagnostics: string[] = [];
    let dir = dirname(packageEntry);
    for (;;) {
      const candidate = join(dir, 'package.json');
      try {
        if (statSync(candidate).isFile()) return candidate;
        diagnostics.push(`${candidate} is not a regular file`);
      } catch (statError) {
        diagnostics.push(`${candidate}: ${errorText(statError)}`);
      }
      const parent = dirname(dir);
      if (parent === dir) {
        throw new Error(
          `${errorText(manifestError)}; package entry search failed: ${diagnostics.join('; ')}`,
        );
      }
      dir = parent;
    }
  }
}

function failResolution(message: string): never {
  throw new PiLaunchResolutionError(message);
}

function readPath<T>(label: string, path: string, action: () => T): T {
  try {
    return action();
  } catch (error) {
    failResolution(`${label} failed for ${path}: ${errorText(error)}`);
  }
}

function isJsonRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseManifest(raw: string | Buffer, manifestPath: string): JsonRecord {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.isBuffer(raw) ? raw.toString('utf8') : raw);
  } catch (error) {
    failResolution(`manifest JSON is invalid at ${manifestPath}: ${errorText(error)}`);
  }
  if (!isJsonRecord(parsed)) failResolution(`manifest is not an object at ${manifestPath}`);
  return parsed;
}

function readPiBin(manifest: JsonRecord, manifestPath: string): string {
  const bin = manifest['bin'];
  if (typeof bin === 'string' && bin.trim().length > 0) return bin;
  if (isJsonRecord(bin)) {
    const pi = bin['yunuspi'];
    if (typeof pi === 'string' && pi.trim().length > 0) return pi;
  }
  failResolution(`manifest bin.yunuspi is missing or malformed at ${manifestPath}`);
}

function pathInside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel) && !rel.split(sep).includes('..'));
}

export function resolvePiLaunch(deps: PiLaunchDependencies = {}): PiLaunchSpec {
  const platform = deps.platform ?? process.platform;
  // Installed launchers explicitly select the owned, session-leased executable.
  // SDK/checkouts resolve the owned package; never fall back to an unrelated PATH pi.
  const env = deps.env ?? process.env;
  const configuredLauncher = env.PI_SUBAGENT_PI_BINARY?.trim();
  if (configuredLauncher) {
    // Node refuses to start a .cmd or .bat without a shell (EINVAL). The installed
    // `<agent>\bin\yunuspi.cmd` only runs `node <agent>\scripts\pi-launch.mjs <core>\dist\cli.js`, so start
    // that command line directly. Twin of windowsLauncherCommand in pi-subagents/src/runs/shared/pi-spawn.ts.
    if (platform === 'win32' && /\.(?:cmd|bat)$/i.test(configuredLauncher)) {
      const agentDir = win32.dirname(win32.dirname(configuredLauncher));
      const coreRoot = env.YUNUSPI_CORE_ROOT?.trim() || win32.join(agentDir, 'runtime', 'core', 'coding-agent');
      return {
        executable: deps.execPath ?? process.execPath,
        argvPrefix: [win32.join(agentDir, 'scripts', 'pi-launch.mjs'), win32.join(coreRoot, 'dist', 'cli.js')],
        kind: 'package-node-cli',
      };
    }
    if (platform === 'win32' && /\.(?:mjs|cjs|js)$/i.test(configuredLauncher))
      return { executable: deps.execPath ?? process.execPath, argvPrefix: [configuredLauncher], kind: 'package-node-cli' };
    return { executable: configuredLauncher, argvPrefix: [], kind: 'path' };
  }

  const resolvePackageJson = deps.resolvePackageJson ?? defaultResolvePackageJson;
  const readFile = deps.readFile ?? readFileSync;
  const realpath = deps.realpath ?? realpathSync;
  const stat = deps.stat ?? statSync;
  const execPath = deps.execPath ?? process.execPath;

  let manifestPath: string;
  try {
    manifestPath = resolvePackageJson(PI_PACKAGE_MANIFEST);
  } catch (error) {
    failResolution(`package manifest resolve failed for ${PI_PACKAGE_MANIFEST}: ${errorText(error)}`);
  }

  const packageRoot = dirname(manifestPath);
  const packageRootReal = readPath('package root realpath', packageRoot, () => realpath(packageRoot));
  const manifest = parseManifest(
    readPath('manifest read', manifestPath, () => readFile(manifestPath)),
    manifestPath,
  );
  if (manifest['name'] !== PI_PACKAGE_NAME) failResolution(`package identity is not ${PI_PACKAGE_NAME}`);
  const bin = readPiBin(manifest, manifestPath);
  const targetCandidate = join(packageRoot, bin);
  const targetReal = readPath('bin target realpath', targetCandidate, () => realpath(targetCandidate));
  if (!pathInside(packageRootReal, targetReal)) {
    failResolution('Pi package bin target resolves outside the package root');
  }
  const targetStat = readPath('bin target stat', targetReal, () => stat(targetReal));
  if (!targetStat.isFile()) failResolution('Pi package bin target is not a regular file');

  const extension = extname(targetReal).toLowerCase();
  if (extension === '.js' || extension === '.cjs' || extension === '.mjs') {
    return { executable: execPath, argvPrefix: [targetReal], kind: 'package-node-cli' };
  }
  if (extension === '.exe' || extension === '.com') {
    return { executable: targetReal, argvPrefix: [], kind: 'package-node-cli' };
  }
  failResolution(`Pi package bin target extension is unsupported: ${extension || '<none>'}`);
}

export function piLaunchArgv(launch: PiLaunchSpec, piArgs: readonly string[]): string[] {
  return [...launch.argvPrefix, ...piArgs];
}

