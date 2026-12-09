/** Finding the optional qmd binary and launching it on every platform. */
import { type ChildProcess, type ExecFileException, type ExecFileOptions, execFile, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

type ExecFileFn = typeof execFile;

function isQmdCommand(file: string | URL): boolean {
	if (typeof file !== "string") return false;
	const basename = file.replace(/\\/g, "/").split("/").pop()?.toLowerCase();
	return basename === "qmd" || basename === "qmd.cmd" || basename === "qmd.exe";
}

const QMD_JS_REL = path.join("node_modules", "@tobilu", "qmd", "dist", "cli", "qmd.js");

const pathEntries = (env: NodeJS.ProcessEnv): string[] =>
	(env.PATH ?? env.Path ?? "").split(path.delimiter).filter(Boolean);

let cachedQmdJsPath: string | null | undefined;

// On Windows, cmd-shim writes the literal `/bin/sh` (the package's shebang
// interpreter) into both qmd.cmd and qmd.ps1, so both shims fail ("system cannot
// find the path specified" / "'/bin/sh.exe' is not recognized") outside
// cygwin/git-bash trees. Bypass them by locating qmd's JS entry in a sibling
// node_modules directory of a PATH entry and running it with node directly, as the
// sh script in bin/qmd does when launched via npm.
function resolveQmdJsPath(env: NodeJS.ProcessEnv = process.env): string | null {
	if (cachedQmdJsPath !== undefined) return cachedQmdJsPath;
	const isFile = (file: string) => { try { return fs.statSync(file).isFile(); } catch { return false; } };
	cachedQmdJsPath = pathEntries(env).map((dir) => path.join(dir, QMD_JS_REL)).find(isFile) ?? null;
	return cachedQmdJsPath;
}

// qmd is usually a global npm or bun install, and a desktop launch or a Node
// version switch (nvm, volta, fnm) often leaves that bin directory off PATH.
// Look in the usual user install places before concluding it is missing.
let cachedQmdBinary: string | undefined;
export function resolveQmdBinary(env: NodeJS.ProcessEnv = process.env, home = env.HOME ?? ""): string {
	if (cachedQmdBinary !== undefined) return cachedQmdBinary;
	const executable = (file: string) => { try { fs.accessSync(file, fs.constants.X_OK); return fs.statSync(file).isFile(); } catch { return false; } };
	const fromPath = () => pathEntries(env).some((dir) => executable(path.join(dir, "qmd")));
	const versions = (dir: string, bin: string) => {
		try {
			return fs.readdirSync(dir).sort((a, b) => b.localeCompare(a, undefined, { numeric: true })).map((version) => path.join(dir, version, bin, "qmd"));
		} catch { return []; }
	};
	let found = "qmd";
	if (env.PI_QMD_BIN && executable(env.PI_QMD_BIN)) found = env.PI_QMD_BIN;
	else if (process.platform !== "win32" && home && !fromPath()) {
		const candidates = [
			path.join(home, ".bun", "bin", "qmd"),
			path.join(home, ".local", "bin", "qmd"),
			path.join(home, ".npm-global", "bin", "qmd"),
			path.join(home, ".volta", "bin", "qmd"),
			...versions(path.join(home, ".nvm", "versions", "node"), "bin"),
			...versions(path.join(home, ".local", "share", "fnm", "node-versions"), path.join("installation", "bin")),
			"/usr/local/bin/qmd",
			"/opt/homebrew/bin/qmd",
		];
		found = candidates.find(executable) ?? "qmd";
	}
	cachedQmdBinary = found;
	return found;
}

/** Forget the resolved binary, so a qmd installed mid-session is found. */
export function resetQmdBinary() {
	cachedQmdBinary = undefined;
}

function isNodeScript(file: string): boolean {
	try {
		const fd = fs.openSync(file, "r");
		try {
			const head = Buffer.alloc(64);
			const bytes = fs.readSync(fd, head, 0, 64, 0);
			return /^#!.*\bnode\b/.test(head.subarray(0, bytes).toString("utf8").split("\n")[0]);
		} finally { fs.closeSync(fd); }
	} catch { return false; }
}

// A resolved node script (an nvm/fnm/volta global install) runs on this
// process's Node, since `#!/usr/bin/env node` fails where node is off PATH.
const nodeScriptLaunch = (file: string, args: readonly string[]) =>
	isQmdCommand(file) && path.isAbsolute(file) && isNodeScript(file) ? { file: process.execPath, args: [file, ...args] } : undefined;

const windowsQmdJs = (file: string) => (process.platform === "win32" && isQmdCommand(file) ? resolveQmdJsPath() : null);

const jsOrDirect = (file: string, args: readonly string[], qmdJs: string | null) =>
	qmdJs ? { file: "node", args: [qmdJs, ...args] } : { file, args: [...args] };

function buildQmdEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	const qmdEnv: NodeJS.ProcessEnv = { ...env, NO_COLOR: "1" };
	delete qmdEnv.FORCE_COLOR;
	return qmdEnv;
}

const execFileWithQmdOptions = ((file: string, args: readonly string[], options: ExecFileOptions, callback: any) => {
	const qmdJs = windowsQmdJs(file);
	const launch = (qmdJs ? undefined : nodeScriptLaunch(file, args ?? [])) ?? jsOrDirect(file, args ?? [], qmdJs);
	const execOptions = isQmdCommand(file) ? { ...options, env: buildQmdEnv(options.env ?? process.env) } : options;
	return execFile(launch.file, launch.args, execOptions, callback);
}) as ExecFileFn;

let execFileFn: ExecFileFn = execFileWithQmdOptions;

/** Override execFile implementation (for testing). */
export function _setExecFileForTest(fn: ExecFileFn) {
	execFileFn = fn;
}

/** Reset execFile implementation (for testing). */
export function _resetExecFileForTest() {
	execFileFn = execFileWithQmdOptions;
}

export function execQmd(
	args: string[],
	timeout: number,
	done: (error: ExecFileException | null, stdout: string, stderr: string) => void,
): ChildProcess | undefined {
	return execFileFn(resolveQmdBinary(), args, { timeout }, done as any);
}

/** Start qmd as its own process, which may outlive this one. */
export function launchQmdDetached(args: string[]): void {
	const file = resolveQmdBinary();
	const launch = nodeScriptLaunch(file, args) ?? jsOrDirect(file, args, windowsQmdJs(file));
	try {
		const child = spawn(launch.file, launch.args, { detached: true, stdio: "ignore", env: buildQmdEnv(process.env), windowsHide: true });
		child.on("error", () => { /* best effort */ });
		child.unref();
	} catch {
		/* best effort */
	}
}
