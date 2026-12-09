/** One line about the machine a session runs on, sent with the first facts line: what the model would
 * otherwise find out with a round of `nproc`, `free`, `nvidia-smi`, `df` and `which` calls, and what decides
 * whether heavy work (training, renders, local models) runs here or elsewhere. Read once, without a shell. */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statfsSync } from "node:fs";
import { cpus, freemem, platform as osPlatform, release, totalmem } from "node:os";
import { delimiter, join } from "node:path";
import { parseProcMeminfo } from "./system-pressure.ts";

/** Commands whose presence changes how a task is approached; looked up on PATH (and where installers put them), never run. */
export const KEY_TOOLS = ["git", "gh", "python3", "uv", "docker", "ffmpeg", "pdftotext", "libreoffice", "cargo", "kaggle"] as const;

export interface MachineProbe {
	os: string;
	cpus: number;
	memTotalGb: number;
	memFreeGb: number;
	/** The CUDA devices `nvidia-smi` lists with their memory, or else the vendor of the display device, or nothing known. */
	gpu?: string;
	cudaGpu: boolean;
	diskFreeGb?: number;
	/** wayland, x11, or headless (no display); undefined off Linux. */
	display?: string;
	tools: { present: string[]; missing: string[] };
}

const gb = (bytes: number): number => Math.round(bytes / 1024 ** 3);

/** The PRETTY_NAME of /etc/os-release without its quotes. */
export function parseOsRelease(text: string): string | undefined {
	const match = /^PRETTY_NAME=("?)(.+)\1\s*$/m.exec(text);
	return match?.[2].trim() || undefined;
}

/** `nvidia-smi --query-gpu=name,memory.total --format=csv,noheader,nounits` → "NVIDIA RTX 4090 24 GB", or "2× NVIDIA RTX 4090 24 GB" for two alike, models joined by commas. */
export function parseNvidiaSmi(text: string): string | undefined {
	const counts = new Map<string, number>();
	for (const line of text.split(/\r?\n/).map(row => row.trim()).filter(Boolean)) {
		const comma = line.lastIndexOf(",");
		const name = (comma < 0 ? line : line.slice(0, comma)).trim();
		const memory = comma < 0 ? NaN : Number(line.slice(comma + 1));
		if (!name) continue;
		const label = `${name}${Number.isFinite(memory) && memory > 0 ? ` ${Math.round(memory / 1024)} GB` : ""}`;
		counts.set(label, (counts.get(label) ?? 0) + 1);
	}
	return counts.size ? [...counts].map(([label, count]) => (count > 1 ? `${count}× ${label}` : label)).join(", ") : undefined;
}

const VENDORS: Record<string, string> = { "0x8086": "Intel", "0x1002": "AMD", "0x10de": "NVIDIA" };

/** The vendor of the first display device under /sys/class/drm, for a machine without a CUDA device. */
function drmVendor(root = "/sys/class/drm"): string | undefined {
	try {
		for (const card of readdirSync(root).filter(name => /^card\d+$/.test(name)).sort()) {
			const id = readFileSync(join(root, card, "device", "vendor"), "utf8").trim();
			if (VENDORS[id]) return VENDORS[id];
		}
	} catch { /* no DRM devices readable: the GPU stays unknown */ }
	return undefined;
}

/** Whether `name` is an executable on PATH; on Windows the PATHEXT forms count. */
export function onPath(name: string, path = process.env.PATH ?? "", platform: NodeJS.Platform = process.platform, exists: (file: string) => boolean = existsSync): boolean {
	const extensions = platform === "win32" ? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";").map(ext => ext.toLowerCase()) : [""];
	return path.split(platform === "win32" ? ";" : delimiter).filter(Boolean)
		.some(dir => extensions.some(ext => exists(join(dir, name + ext))));
}

/** The command names a tool goes by on a platform: Windows ships Python as python or py, LibreOffice starts as soffice. */
function toolNames(tool: string, platform: NodeJS.Platform): string[] {
	if (tool === "python3" && platform === "win32") return ["python3", "python", "py"];
	if (tool === "libreoffice") return ["libreoffice", "soffice"];
	return [tool];
}

/** Where an installer puts LibreOffice without adding it to PATH. */
function libreOfficeOutsidePath(platform: NodeJS.Platform, exists: (file: string) => boolean): boolean {
	if (platform === "darwin") return exists("/Applications/LibreOffice.app/Contents/MacOS/soffice");
	if (platform === "win32") return [process.env.ProgramFiles, process.env["ProgramFiles(x86)"]].some(dir => Boolean(dir) && exists(join(dir!, "LibreOffice", "program", "soffice.exe")));
	return false;
}

/** Whether a key tool is installed: on PATH under any of its names, or in its installer's usual place. */
export function toolInstalled(tool: string, platform: NodeJS.Platform = process.platform, path = process.env.PATH ?? "", exists: (file: string) => boolean = existsSync): boolean {
	return toolNames(tool, platform).some(name => onPath(name, path, platform, exists)) || (tool === "libreoffice" && libreOfficeOutsidePath(platform, exists));
}

function osName(platform: NodeJS.Platform): string {
	if (platform === "linux") {
		try { return parseOsRelease(readFileSync("/etc/os-release", "utf8")) ?? `Linux ${release()}`; } catch { return `Linux ${release()}`; }
	}
	if (platform === "darwin") return `macOS (Darwin ${release()})`;
	if (platform === "win32") return `Windows (${release()})`;
	return `${platform} ${release()}`;
}

/** Reads the machine. Every part is best effort: what cannot be read is left out, never guessed. */
export function probeMachine(cwd: string, platform: NodeJS.Platform = osPlatform()): MachineProbe {
	let memFreeGb = gb(freemem());
	if (platform === "linux") {
		try {
			const info = parseProcMeminfo(readFileSync("/proc/meminfo", "utf8"));
			if (info) memFreeGb = Math.round(info.memAvailableMb / 1024);
		} catch { /* freemem stays */ }
	}
	let gpu: string | undefined, cudaGpu = false;
	if (onPath("nvidia-smi")) {
		try {
			gpu = parseNvidiaSmi(execFileSync("nvidia-smi", ["--query-gpu=name,memory.total", "--format=csv,noheader,nounits"], { encoding: "utf8", timeout: 1500, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] }));
			cudaGpu = Boolean(gpu);
		} catch { /* driver present but not answering: no CUDA claim */ }
	}
	if (!gpu && platform === "linux") {
		const vendor = drmVendor();
		if (vendor) gpu = `${vendor} graphics`;
	}
	let diskFreeGb: number | undefined;
	try { const stats = statfsSync(cwd); diskFreeGb = gb(stats.bavail * stats.bsize); } catch { /* unknown */ }
	const display = platform !== "linux" ? undefined
		: process.env.WAYLAND_DISPLAY || process.env.XDG_SESSION_TYPE === "wayland" ? "wayland"
		: process.env.DISPLAY ? "x11" : "headless";
	const present: string[] = [], missing: string[] = [];
	for (const tool of KEY_TOOLS) (toolInstalled(tool, platform) ? present : missing).push(tool);
	return { os: osName(platform), cpus: cpus().length, memTotalGb: gb(totalmem()), memFreeGb, gpu, cudaGpu, diskFreeGb, display, tools: { present, missing } };
}

/** `Machine: Ubuntu 26.04, 12 CPUs, 21 of 38 GB RAM free, no CUDA GPU (Intel graphics), 120 GB free disk here, Wayland desktop; has git uv ffmpeg; not on PATH: gh docker.` */
export function machineLine(probe: MachineProbe): string {
	const parts = [probe.os, `${probe.cpus} CPUs`, `${probe.memFreeGb} of ${probe.memTotalGb} GB RAM free`];
	parts.push(probe.cudaGpu ? `GPU ${probe.gpu}` : `no CUDA GPU${probe.gpu ? ` (${probe.gpu})` : ""}`);
	if (probe.diskFreeGb !== undefined) parts.push(`${probe.diskFreeGb} GB free disk here`);
	if (probe.display) parts.push(probe.display === "headless" ? "no display" : `${probe.display === "wayland" ? "Wayland" : "X11"} desktop`);
	let line = `Machine: ${parts.join(", ")}`;
	if (probe.tools.present.length) line += `; has ${probe.tools.present.join(" ")}`;
	if (probe.tools.missing.length) line += `; not on PATH: ${probe.tools.missing.join(" ")}`;
	return `${line}.`;
}
