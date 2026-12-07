#!/usr/bin/env node
// Reports which programs YunusPi can use on this computer, and how to install
// the missing ones. Probes only: it never installs anything or uses the network.
//
//   node agent/scripts/doctor.mjs [--json] [--brief]
//
// Exit code is 0 when every required program is present, 1 otherwise.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const MIN_NODE_VERSION = "22.19.0";
const PROBE_TIMEOUT_MS = 5000;
const PROVIDER_KEYS = [
    "OPENAI_API_KEY",
    "ANTHROPIC_API_KEY",
    "DEEPSEEK_API_KEY",
    "OPENROUTER_API_KEY",
    "GEMINI_API_KEY",
    "XAI_API_KEY",
    "GROQ_API_KEY",
    "MISTRAL_API_KEY",
];
const CHROMIUM_INSTALL = "node scripts/install.mjs --apply --install-deps --with-browser";
const NODE_INSTALL = "Install Node.js 22.19.0 or later from https://nodejs.org";

const PROGRAM_SPECS = [
    { id: "node", required: true, purpose: "runs YunusPi" },
    { id: "git", required: true, purpose: "version control and updates" },
    { id: "bash", required: true, purpose: "the shell tool" },
    { id: "bwrap", required: true, purpose: "command isolation", platforms: ["linux"] },
    { id: "seatbelt", required: true, purpose: "command isolation", platforms: ["darwin"] },
    { id: "rg", required: false, purpose: "fast file search" },
    { id: "python", required: false, purpose: "scripts and data work" },
    { id: "chromium", required: false, purpose: "browser tools and screenshots" },
    { id: "ffmpeg", required: false, purpose: "video and audio tools" },
    { id: "blender", required: false, purpose: "3D tools" },
    { id: "libreoffice", required: false, purpose: "office documents" },
    { id: "tesseract", required: false, purpose: "reading text in images" },
    { id: "imagemagick", required: false, purpose: "image work and desktop screenshots" },
    { id: "xdotool", required: false, purpose: "desktop control", platforms: ["linux"] },
    { id: "secret-tool", required: false, purpose: "reading your browser sign-in", platforms: ["linux"] },
    { id: "yt-dlp", required: false, purpose: "media downloads" },
];

const COMMANDS = {
    git: [["git", ["--version"]]],
    rg: [["rg", ["--version"]]],
    ffmpeg: [["ffmpeg", ["-version"]]],
    blender: [["blender", ["--version"]]],
    libreoffice: [["soffice", ["--version"]]],
    tesseract: [["tesseract", ["--version"]]],
    imagemagick: [["magick", ["-version"]], ["convert", ["-version"]]],
    "yt-dlp": [["yt-dlp", ["--version"]]],
};

const APT_PACKAGES = {
    "secret-tool": "libsecret-tools",
    git: "git",
    bash: "bash",
    bwrap: "bubblewrap",
    rg: "ripgrep",
    python: "python3",
    ffmpeg: "ffmpeg",
    blender: "blender",
    libreoffice: "libreoffice",
    tesseract: "tesseract-ocr",
    imagemagick: "imagemagick",
    xdotool: "xdotool",
    "yt-dlp": "yt-dlp",
};
const DNF_PACKAGES = {
    "secret-tool": "libsecret", ...APT_PACKAGES, tesseract: "tesseract", imagemagick: "ImageMagick" };
const PACMAN_PACKAGES = {
    "secret-tool": "libsecret", ...APT_PACKAGES, tesseract: "tesseract", imagemagick: "imagemagick", libreoffice: "libreoffice-fresh" };

const WINGET_IDS = {
    git: "Git.Git",
    bash: "Git.Git",
    rg: "BurntSushi.ripgrep.MSVC",
    python: "Python.Python.3.13",
    ffmpeg: "Gyan.FFmpeg",
    blender: "BlenderFoundation.Blender",
    libreoffice: "TheDocumentFoundation.LibreOffice",
    tesseract: "UB-Mannheim.TesseractOCR",
    imagemagick: "ImageMagick.ImageMagick",
    "yt-dlp": "yt-dlp.yt-dlp",
};

const SEATBELT = "/usr/bin/sandbox-exec";

// Programs Homebrew ships as applications, not command-line formulas.
const BREW_CASKS = new Set(["blender", "libreoffice"]);

const BREW_NAMES = {
    git: "git",
    bash: "bash",
    rg: "ripgrep",
    python: "python",
    ffmpeg: "ffmpeg",
    blender: "blender",
    libreoffice: "libreoffice",
    tesseract: "tesseract",
    imagemagick: "imagemagick",
    "yt-dlp": "yt-dlp",
};

function packagesFor(platform, manager) {
    if (platform === "darwin") return BREW_NAMES;
    if (manager === "dnf") return DNF_PACKAGES;
    if (manager === "pacman") return PACMAN_PACKAGES;
    return APT_PACKAGES;
}

function packageName(id, platform, manager) {
    return packagesFor(platform, manager)[id] || null;
}

/** The command a person can run to install one program, or null when the plan
 * has no entry for this platform. */
export function installLine(id, { platform, manager } = {}) {
    if (id === "chromium") return CHROMIUM_INSTALL;
    if (id === "node") return NODE_INSTALL;
    if (platform === "win32") {
        const wingetId = WINGET_IDS[id];
        return wingetId ? `winget install --id ${wingetId} -e` : null;
    }
    if (platform === "darwin") {
        const name = BREW_NAMES[id];
        if (!name) return null;
        return BREW_CASKS.has(id) ? `brew install --cask ${name}` : `brew install ${name}`;
    }
    const name = packageName(id, platform, manager);
    if (!name) return null;
    if (manager === "apt") return `sudo apt install -y ${name}`;
    if (manager === "dnf") return `sudo dnf install -y ${name}`;
    if (manager === "pacman") return `sudo pacman -S --needed ${name}`;
    return name;
}

function firstVersion(stdout) {
    const line = String(stdout || "").split(/\r?\n/).find((item) => item.trim()) || "";
    const match = line.match(/\d+\.\d+(?:\.\d+)?(?:[\w.+-]*)?/);
    return match ? match[0] : line.trim() || null;
}

function parseVersion(value) {
    const match = /^v?(\d+)\.(\d+)(?:\.(\d+))?/.exec(String(value || "").trim());
    return match ? [Number(match[1]), Number(match[2]), Number(match[3] || 0)] : null;
}

function atLeastVersion(version, minimum) {
    const actual = parseVersion(version);
    const wanted = parseVersion(minimum);
    if (!actual || !wanted) return false;
    for (let index = 0; index < 3; index += 1) {
        if (actual[index] !== wanted[index]) return actual[index] > wanted[index];
    }
    return true;
}

function homeDir(env) {
    return env.HOME || env.USERPROFILE || os.homedir();
}

function playwrightCacheDir(platform, env) {
    if (env.PLAYWRIGHT_BROWSERS_PATH) return env.PLAYWRIGHT_BROWSERS_PATH;
    if (platform === "win32") {
        const local = env.LOCALAPPDATA || path.join(homeDir(env), "AppData", "Local");
        return path.join(local, "ms-playwright");
    }
    if (platform === "darwin") return path.join(homeDir(env), "Library", "Caches", "ms-playwright");
    return path.join(homeDir(env), ".cache", "ms-playwright");
}

function detectManager(env, exists) {
    const dirs = String(env.PATH || "").split(path.delimiter).filter(Boolean);
    for (const dir of [...dirs, "/usr/bin", "/bin", "/usr/local/bin", "/usr/sbin"]) {
        if (exists(path.join(dir, "apt-get"))) return "apt";
        if (exists(path.join(dir, "dnf"))) return "dnf";
        if (exists(path.join(dir, "pacman"))) return "pacman";
    }
    return null;
}

function probeWithCommands(commands, run) {
    for (const [command, args] of commands) {
        const result = run(command, args);
        if (result && result.ok) return { status: "ready", version: firstVersion(result.stdout) };
    }
    return { status: "missing", version: null };
}

function isolationLine(platform, bwrapReady, seatbeltReady) {
    if (platform === "win32") {
        return "off on Windows. Commands run without the Linux sandbox; WSL2 gives the isolated runtime.";
    }
    if (platform === "linux") {
        return bwrapReady
            ? "commands run inside bubblewrap."
            : "bubblewrap is missing. Commands will not start until it is installed.";
    }
    if (platform === "darwin") {
        return seatbeltReady
            ? "commands run inside Seatbelt (sandbox-exec)."
            : `Seatbelt is missing (${SEATBELT}). Commands will not start.`;
    }
    return "commands run without the Linux sandbox.";
}

function providerLine(providerKeys) {
    const names = providerKeys.env || [];
    if (!providerKeys.savedLogin && names.length === 0) {
        return "Provider keys: none found. Add one in the desktop app (Settings, Provider keys) or set an environment variable such as OPENAI_API_KEY.";
    }
    const parts = [];
    if (providerKeys.savedLogin) parts.push("a saved login exists");
    if (names.length > 0) parts.push(`${names.join(", ")} ${names.length === 1 ? "is" : "are"} set`);
    return `Provider keys: ${parts.join(" and ")}.`;
}

function combinedInstallLine(report) {
    const missing = report.programs.filter((program) => program.status === "missing" && !program.required);
    if (missing.length === 0) return null;
    if (report.platformKind === "win32") {
        const lines = [];
        for (const program of missing) {
            if (program.install && !lines.includes(program.install)) lines.push(program.install);
        }
        return lines.join("; ");
    }
    const installable = missing.filter((program) => program.id !== "chromium");
    const names = installable.map((program) => packageName(program.id, report.platformKind, report.manager)).filter(Boolean);
    const parts = [];
    if (names.length > 0) {
        if (report.platformKind === "darwin") {
            const casks = installable.filter((program) => BREW_CASKS.has(program.id)).map((program) => BREW_NAMES[program.id]);
            const formulas = names.filter((name) => !casks.includes(name));
            if (formulas.length > 0) parts.push(`brew install ${formulas.join(" ")}`);
            if (casks.length > 0) parts.push(`brew install --cask ${casks.join(" ")}`);
        } else if (report.manager === "apt") parts.push(`sudo apt install -y ${names.join(" ")}`);
        else if (report.manager === "dnf") parts.push(`sudo dnf install -y ${names.join(" ")}`);
        else if (report.manager === "pacman") parts.push(`sudo pacman -S --needed ${names.join(" ")}`);
        else parts.push(names.join(" "));
    }
    if (missing.some((program) => program.id === "chromium")) parts.push(CHROMIUM_INSTALL);
    return parts.join("; ");
}

function briefLine(report) {
    const readyCount = report.programs.filter((program) => program.status === "ready").length;
    const missing = report.programs.filter((program) => program.status === "missing");
    if (missing.length === 0) return `Ready: ${readyCount} programs. Nothing missing.`;
    const names = missing.map((program) => (program.required ? `${program.id} (required)` : program.id)).join(", ");
    return `Ready: ${readyCount} programs. Missing: ${names}. Run \`yunuspi doctor\` for the install lines.`;
}

function defaultText(report) {
    const header = ["YunusPi doctor", report.version, report.platform].filter(Boolean).join(" \u00b7 ");
    const sections = [];

    const idWidth = Math.max(0, ...report.programs.map((program) => program.id.length)) + 2;
    const missing = report.programs.filter((program) => program.status === "missing");
    const purposeWidth = missing.length > 0 ? Math.max(...missing.map((program) => program.purpose.length)) + 2 : 0;
    const ready = report.programs.filter((program) => program.status === "ready");

    if (ready.length > 0) {
        sections.push("Ready");
        for (const program of ready) sections.push(`  ${program.id.padEnd(idWidth)}${program.version || ""}`.trimEnd());
    }

    const requiredMissing = missing.filter((program) => program.required);
    if (requiredMissing.length > 0) {
        sections.push("Missing, required");
        for (const program of requiredMissing) sections.push(formatMissing(program, idWidth, purposeWidth));
    }

    const optionalMissing = missing.filter((program) => !program.required);
    if (optionalMissing.length > 0) {
        sections.push("Missing, optional");
        for (const program of optionalMissing) sections.push(formatMissing(program, idWidth, purposeWidth));
    }

    const combined = combinedInstallLine(report);
    if (combined) {
        sections.push("Install the optional ones together:");
        sections.push(`  ${combined}`);
    }

    const lines = [header, ""];
    if (sections.length > 0) lines.push(...sections, "");
    lines.push(providerLine(report.providerKeys));
    lines.push(`Isolation: ${report.isolation}`);
    return `${lines.join("\n")}\n`;
}

function formatMissing(program, idWidth, purposeWidth) {
    return `  ${program.id.padEnd(idWidth)}${program.purpose.padEnd(purposeWidth)}${program.install || ""}`.trimEnd();
}

/** Render a report as plain text (default), a one-line brief, or JSON. */
export function render(report, mode = "default") {
    if (mode === "json") {
        const payload = {
            version: report.version,
            platform: report.platform,
            programs: report.programs,
            providerKeys: report.providerKeys,
            isolation: report.isolation,
        };
        return `${JSON.stringify(payload, null, 2)}\n`;
    }
    if (mode === "brief") return `${briefLine(report)}\n`;
    return defaultText(report);
}

/** 0 when every required program is present, 1 otherwise. */
export function exitCode(report) {
    return report.programs.every((program) => !program.required || program.status === "ready") ? 0 : 1;
}

/**
 * Probe the machine through injected side effects so tests need no real programs.
 * `run(command, args)` returns {ok, stdout}; `exists(target)` returns a boolean;
 * `readdir(dir)` returns directory entry names. `manager` overrides detection.
 */
export function probePrograms({
    platform = process.platform,
    env = process.env,
    run = realRun,
    exists = realExists,
    readdir = realReaddir,
    manager,
    nodeVersion = process.version,
    version = null,
    osInfo = null,
    agentDir,
} = {}) {
    const resolvedManager = platform === "linux" ? (manager !== undefined ? manager : detectManager(env, exists)) : null;

    const programs = PROGRAM_SPECS.filter((spec) => !spec.platforms || spec.platforms.includes(platform)).map((spec) => {
        let result;
        if (spec.id === "node") {
            const displayVersion = String(nodeVersion || "").replace(/^v/, "");
            result = { status: atLeastVersion(displayVersion, MIN_NODE_VERSION) ? "ready" : "missing", version: displayVersion || null };
        } else if (spec.id === "chromium") {
            let names = [];
            try {
                names = readdir(playwrightCacheDir(platform, env)) || [];
            } catch {
                names = [];
            }
            const folder = names.find((name) => String(name).startsWith("chromium"));
            result = folder ? { status: "ready", version: folder } : { status: "missing", version: null };
        } else if (spec.id === "bash") {
            result = probeWithCommands([["bash", ["--version"]]], run);
            if (result.status === "missing" && platform === "win32") {
                const gitBash = path.join(env.ProgramFiles || "C:\\Program Files", "Git", "bin", "bash.exe");
                if (exists(gitBash)) {
                    const byPath = run(gitBash, ["--version"]);
                    result = { status: "ready", version: byPath && byPath.ok ? firstVersion(byPath.stdout) : "installed" };
                }
            }
        } else if (spec.id === "python") {
            const commands = platform === "win32"
                ? [["py", ["-3", "--version"]], ["python", ["--version"]]]
                : [["python3", ["--version"]]];
            result = probeWithCommands(commands, run);
        } else if (spec.id === "bwrap") {
            result = probeWithCommands([["bwrap", ["--version"]]], run);
        } else if (spec.id === "seatbelt") {
            result = exists(SEATBELT) ? { status: "ready", version: null } : { status: "missing", version: null };
        } else if (spec.id === "secret-tool") {
            // It has no version flag, so being on PATH is the check.
            const found = String(env.PATH || "").split(path.delimiter).some((dir) => dir && exists(path.join(dir, "secret-tool")));
            result = { status: found ? "ready" : "missing", version: null };
        } else if (spec.id === "xdotool") {
            result = probeWithCommands([["xdotool", ["version"]]], run);
        } else {
            result = probeWithCommands(COMMANDS[spec.id] || [], run);
        }
        return {
            id: spec.id,
            status: result.status,
            required: spec.required,
            version: result.version,
            purpose: spec.purpose,
            install: installLine(spec.id, { platform, manager: resolvedManager }),
        };
    });

    const resolvedAgentDir = agentDir || env.PI_CODING_AGENT_DIR || path.resolve(import.meta.dirname, "..");
    const savedLogin = Boolean(exists(path.join(resolvedAgentDir, "auth.json")));
    const providerEnv = PROVIDER_KEYS.filter((name) => typeof env[name] === "string" && env[name].length > 0);
    const bwrap = programs.find((program) => program.id === "bwrap");
    const seatbelt = programs.find((program) => program.id === "seatbelt");

    return {
        version,
        platform: osInfo ? `${osInfo.type} ${osInfo.release} (${osInfo.arch})` : null,
        platformKind: platform,
        programs,
        providerKeys: { env: providerEnv, savedLogin },
        isolation: isolationLine(platform, Boolean(bwrap && bwrap.status === "ready"), Boolean(seatbelt && seatbelt.status === "ready")),
        manager: resolvedManager,
    };
}

function realRun(command, args) {
    try {
        const result = spawnSync(command, args, {
            encoding: "utf8",
            timeout: PROBE_TIMEOUT_MS,
            windowsHide: true,
            stdio: ["ignore", "pipe", "pipe"],
        });
        if (result.error || result.status !== 0) return { ok: false, stdout: result.stdout || "" };
        return { ok: true, stdout: result.stdout || "" };
    } catch {
        return { ok: false, stdout: "" };
    }
}

function realExists(target) {
    try {
        return fs.existsSync(target);
    } catch {
        return false;
    }
}

function realReaddir(dir) {
    try {
        return fs.readdirSync(dir);
    } catch {
        return [];
    }
}

function findPackageVersion(startDir) {
    let dir = path.resolve(startDir);
    for (;;) {
        // A checkout has the manifest beside agent/; an installation keeps it under runtime/.
        for (const manifest of [path.join(dir, "package.json"), path.join(dir, "runtime", "package.json")]) {
            try {
                const parsed = JSON.parse(fs.readFileSync(manifest, "utf8"));
                if (parsed && parsed.name === "yunuspi") return parsed.version || null;
            } catch {
                // No readable manifest here; keep looking.
            }
        }
        const parent = path.dirname(dir);
        if (parent === dir) return null;
        dir = parent;
    }
}

function isDirectRun() {
    if (!process.argv[1]) return false;
    const invoked = path.resolve(process.argv[1]);
    const modulePath = fileURLToPath(import.meta.url);
    if (invoked === modulePath) return true;
    try {
        return fs.realpathSync(invoked) === fs.realpathSync(modulePath);
    } catch {
        return false;
    }
}

if (isDirectRun()) {
    const args = process.argv.slice(2);
    const mode = args.includes("--json") ? "json" : args.includes("--brief") ? "brief" : "default";
    const report = probePrograms({
        platform: process.platform,
        env: process.env,
        run: realRun,
        exists: realExists,
        readdir: realReaddir,
        version: findPackageVersion(import.meta.dirname),
        osInfo: { type: os.type(), release: os.release(), arch: os.arch() },
    });
    process.stdout.write(render(report, mode));
    process.exitCode = exitCode(report);
}
