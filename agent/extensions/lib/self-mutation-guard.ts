/** Launch-scoped harness maintenance authority. Never derive authority from tool cwd. */
import * as fs from "node:fs";
import * as path from "node:path";
import { randomBytes } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { seatbeltCommand } from "./seatbelt-profile.ts";

/** A path component separator: both `\\` and `/` on Windows, where either names the same folder. */
const PATH_SPLIT = path.sep === "\\" ? /[\\/]/ : path.sep;
/** A leading `~` names the home directory when a separator (or nothing) follows it. */
const HOME_PREFIX = path.sep === "\\" ? /^~(?=[\\/]|$)/ : /^~(?=\/|$)/;

export function canonicalMutationPath(
  input: string,
  cwd = process.cwd(),
  followLeaf = true,
): string {
  // Resolve components before '..': path.resolve would erase a symlink/..
  // pair before the filesystem can interpret it. Follow dangling links too.
  const absolute = path.isAbsolute(input) ? input : cwd + path.sep + input;
  let current = path.parse(absolute).root,
    links = 0;
  const pending = absolute.slice(current.length).split(PATH_SPLIT);
  while (pending.length) {
    const part = pending.shift()!;
    if (!part || part === ".") continue;
    if (part === "..") {
      current = path.dirname(current);
      continue;
    }
    const candidate = path.join(current, part);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(candidate);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      current = candidate;
      continue;
    }
    if (stat.isSymbolicLink()) {
      if (!followLeaf && pending.length === 0) {
        current = candidate;
        continue;
      }
      if (++links > 40) throw new Error("Too many symbolic links");
      const link = fs.readlinkSync(candidate);
      if (path.isAbsolute(link)) current = path.parse(link).root;
      pending.unshift(
        ...link
          .slice(path.isAbsolute(link) ? current.length : 0)
          .split(PATH_SPLIT),
      );
    } else {
      if (pending.some(Boolean) && !stat.isDirectory())
        throw new Error("Non-directory path ancestor");
      current = candidate;
    }
  }
  return current;
}
export function containsPath(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return (
    relative === "" ||
    (!relative.startsWith(".." + path.sep) &&
      relative !== ".." &&
      !path.isAbsolute(relative))
  );
}
/** Installed module location owns scope; custom --target names are agent roots,
 * not children of an implicitly trusted parent harness. */
export const AGENT_ROOT = canonicalMutationPath(
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../.."),
);
export function maintenanceRootForAgent(agent: string, home = homedir()): string | undefined {
  const actual = canonicalMutationPath(agent), userHome = canonicalMutationPath(home);
  const broad = [path.parse(actual).root, "/tmp", "/var/tmp", tmpdir(), userHome].map(value => canonicalMutationPath(value));
  const dedicated = (root: string) =>
    !broad.includes(root) &&
    !containsPath(root, userHome);
  if (!dedicated(actual)) return undefined;
  const parent = path.dirname(actual);
  return path.basename(actual) === "agent" && dedicated(parent) ? parent : actual;
}
const maintenanceRoot = maintenanceRootForAgent(AGENT_ROOT);
export const HARNESS_ROOT = maintenanceRoot ?? AGENT_ROOT;
const INITIAL_CWD = canonicalMutationPath(process.cwd());
export const SELF_MUTATION_ALLOWED =
  process.env.PI_HARNESS_MUTATION_DENIED !== "1" &&
  process.env.PI_SUBAGENT_CHILD !== "1" &&
  maintenanceRoot !== undefined &&
  containsPath(HARNESS_ROOT, INITIAL_CWD);
// Children inherit denial even if they change cwd or import another copy of this module.
if (!SELF_MUTATION_ALLOWED) process.env.PI_HARNESS_MUTATION_DENIED = "1";

/** Global skill sources are captured from trusted harness configuration, never
 * from the tool cwd or project settings. Preserve both symlink entries and
 * referents, including absent destinations where an installer could add skills.
 */
export function discoverMutationRoots(harness: string, home: string, agentDirectory = path.join(harness, "agent")): string[] {
  const agent = canonicalMutationPath(agentDirectory),
    roots = new Set<string>();
  if (!containsPath(canonicalMutationPath(harness), agent))
    throw new Error("Agent directory must be inside the protected installation scope");
  const skillTrees: string[] = [];
  const addPath = (input: string, base = agent): string => {
    const raw = input.replace(HOME_PREFIX, home);
    const physical = canonicalMutationPath(raw, base);
    if (
      [path.parse(physical).root, "/tmp", "/var/tmp", tmpdir(), home].some((root) => physical === canonicalMutationPath(root)) ||
      containsPath(physical, canonicalMutationPath(home))
    )
      throw new Error(
        "Global skill scope is too broad; configure explicit skill directories in a maintenance session",
      );
    roots.add(physical);
    // A parent symlink can redirect an entire skill tree. Its directory entry
    // must be protected as well as the files currently reached through it.
    for (
      let at = path.resolve(base, raw);
      at !== path.dirname(at);
      at = path.dirname(at)
    ) {
      try {
        if (fs.lstatSync(at).isSymbolicLink())
          roots.add(canonicalMutationPath(at, base, false));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    return physical;
  };
  addPath(harness);
  for (const candidate of [
    path.join(agent, "skills"),
    path.join(home, ".agents/skills"),
    path.join(home, ".codex/skills"),
  ])
    skillTrees.push(addPath(candidate));
  const settings = path.join(agent, "settings.json");
  try {
    const stat = fs.statSync(settings);
    if (!stat.isFile() || stat.size > 1_048_576)
      throw new Error("Global skill settings cannot be safely read");
    addPath(settings);
    const config = JSON.parse(fs.readFileSync(settings, "utf8"));
    if (config.skills !== undefined && !Array.isArray(config.skills))
      throw new Error("Global skills must be an array of paths");
    if ((config.skills?.length ?? 0) > 256)
      throw new Error("Too many global skill paths; narrow the configuration");
    for (const entry of config.skills ?? []) {
      if (typeof entry !== "string" || !entry.trim() || /^[!-]/.test(entry))
        continue;
      const source = entry.replace(/^\+/, "");
      if (/[*?\[\]{}]/.test(source))
        throw new Error(
          "Use explicit global skill directories instead of glob patterns for write isolation",
        );
      skillTrees.push(addPath(source));
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const visited = new Set<string>();
  let scanned = 0;
  while (skillTrees.length) {
    const current = skillTrees.pop()!;
    if (visited.has(current)) continue;
    visited.add(current);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    if (!stat.isDirectory()) continue;
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      // Match the loader's hidden-directory and dependency exclusions.
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      if (++scanned > 100_000 || roots.size > 512)
        throw new Error(
          "Global skill discovery exceeded its bound; narrow the configured roots",
        );
      const candidate = path.join(current, entry.name);
      if (entry.isSymbolicLink()) skillTrees.push(addPath(candidate));
      else if (entry.isDirectory()) skillTrees.push(candidate);
    }
  }
  const all = [...roots];
  return all
    .filter(
      (root) =>
        !all.some((parent) => parent !== root && containsPath(parent, root)),
    )
    .sort();
}

let rootDiscoveryFailed = false;
// Every extension evaluates its own copy of this module, so a start-up walks the global skill trees once per
// copy (~20 ms each, 17 copies). Copies loaded together share one walk; a later reload walks again, and a
// changed settings.json (which names the skill roots) never reuses an older answer.
const ROOTS_SHARE_MS = 15_000;
const rootsShared: Map<string, { at: number; settings: string; roots?: string[] }> =
  ((globalThis as any)[Symbol.for("yunus-pi.mutation-roots.v1")] ??= new Map());
function discoverMutationRootsOnce(harness: string, home: string, agent: string): string[] {
  let settings = "none";
  try {
    const info = fs.statSync(path.join(agent, "settings.json"));
    settings = `${info.ino}:${info.size}:${info.mtimeMs}`;
  } catch {
    /* an absent settings file is part of the signature */
  }
  const key = JSON.stringify([harness, home, agent]);
  const hit = rootsShared.get(key);
  if (hit && hit.settings === settings && Date.now() - hit.at < ROOTS_SHARE_MS) {
    if (!hit.roots) throw new Error("Global skill discovery failed earlier in this load");
    return [...hit.roots];
  }
  try {
    const roots = discoverMutationRoots(harness, home, agent);
    rootsShared.set(key, { at: Date.now(), settings, roots: [...roots] });
    return roots;
  } catch (error) {
    rootsShared.set(key, { at: Date.now(), settings });
    throw error;
  }
}
export const PROTECTED_MUTATION_ROOTS: readonly string[] = Object.freeze(
  (() => {
    try {
      return discoverMutationRootsOnce(HARNESS_ROOT, homedir(), AGENT_ROOT);
    } catch {
      rootDiscoveryFailed = true;
      return [HARNESS_ROOT];
    }
  })(),
);
const discoveryFailure =
  "Unable to determine protected global skill paths. Use a harness maintenance session to check settings.json and skill-directory permissions; no unguarded mutation was allowed.";
const maintenanceSkill = [
  path.join(AGENT_ROOT, "skills/harness-self-maintenance/SKILL.md"),
  path.join(homedir(), "skills/harness-self-maintenance/SKILL.md"),
].find((candidate) => fs.existsSync(candidate));
/** The YunusPi source checkout (or one of its worktrees) is the nearest directory
 * holding both the harness sources and the installer `yunuspi update --source`
 * runs. The live install carries the sources but no root-level installer. */
const SOURCE_CHECKOUT_MARKERS = ["agent/extensions/lib/self-mutation-guard.ts", "scripts/install.mjs"];
export function harnessSourceRoot(cwd: string): string | undefined {
  let dir = cwd;
  for (let depth = 0; depth < 16; depth++) {
    if (SOURCE_CHECKOUT_MARKERS.every((marker) => fs.existsSync(path.join(dir, marker)))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}
/** Where a session that maintains YunusPi edits, ships and verifies. The live
 * install is edited only through a source checkout; a session in the checkout
 * cannot write the install, so its deploy step belongs to a session launched in
 * the install (or the user). Undefined when `cwd` is neither. */
export function harnessMaintenanceNote(cwd: string, allowed: boolean, agentRoot = AGENT_ROOT, installRoot = HARNESS_ROOT): string | undefined {
  const source = harnessSourceRoot(cwd);
  // Allowed in a source checkout means the checkout is the running install: nothing to deploy.
  if (allowed === (source !== undefined)) return undefined;
  const deploy = `${path.join(agentRoot, "bin/yunuspi")} update --source ${source ?? "<checkout>"}`;
  const verify = `node ${path.join(agentRoot, "scripts/verify-harness.mjs")}`;
  const steps = "The operate skill's YunusPi self-maintenance section has the steps.";
  return source
    ? `This is the YunusPi source checkout: edit and test here, then commit and push main. This session cannot write the live install, so \`${deploy}\` runs from a session launched in ${installRoot} or by the user, and \`${verify}\` verifies it. ${steps}`
    : `This is the live YunusPi install: edit and test in the YunusPi source checkout instead, then commit and push its main. Deploy with \`${deploy}\` and verify with \`${verify}\`. ${steps}`;
}
const maintenanceNote = harnessMaintenanceNote(INITIAL_CWD, SELF_MUTATION_ALLOWED);
const MAINTENANCE_RULES = `Harness maintenance: inspect ${maintenanceSkill ? JSON.stringify(maintenanceSkill) : "the harness-self-maintenance skill"} and current maintenance map before changes. Preserve credentials and runtime state; make focused reversible edits, run relevant checks, and export only reviewed non-sensitive files. Child agents have no independent maintenance authority.`;
export const SELF_MUTATION_GUIDANCE = SELF_MUTATION_ALLOWED && maintenanceNote ? `${MAINTENANCE_RULES} ${maintenanceNote}` : MAINTENANCE_RULES;
/** A session that cannot write the install but runs in its source checkout still gets the maintenance note. Children never do: they have no maintenance authority. */
export const HARNESS_SOURCE_GUIDANCE = SELF_MUTATION_ALLOWED || process.env.PI_SUBAGENT_CHILD === "1" ? undefined : maintenanceNote;

export type SelfEditMode = "source-checkout" | "live-install" | "runtime-share" | "none";

export interface SelfEditContext {
  mode: SelfEditMode;
  cwd: string;
  sourceRoot?: string;
  installRoot: string;
  agentRoot: string;
  shareRoot: string;
  configRoot: string;
  guidance?: string;
}

const RUNTIME_DATA_DIRS = new Set([
  "memory",
  "sessions",
  "task-state",
  "checkpoints",
  "reminders",
]);

function safeCanonicalPath(input: string, cwd = process.cwd()): string {
  try {
    return canonicalMutationPath(input, cwd);
  } catch {
    return path.resolve(cwd, input);
  }
}

function isSourceCheckoutDir(dir: string): boolean {
  return SOURCE_CHECKOUT_MARKERS.every((marker) =>
    fs.existsSync(path.join(dir, marker)),
  );
}

export function discoverHarnessSourceRoot(
  cwd: string,
  options?: { agentRoot?: string; installRoot?: string; home?: string },
): string | undefined {
  const canonicalCwd = safeCanonicalPath(cwd);
  const direct = harnessSourceRoot(canonicalCwd);
  if (direct) return direct;

  const home = safeCanonicalPath(options?.home ?? homedir());
  const agentRoot = safeCanonicalPath(options?.agentRoot ?? AGENT_ROOT);
  const installRoot = safeCanonicalPath(options?.installRoot ?? HARNESS_ROOT);

  for (const base of [agentRoot, installRoot]) {
    for (const metaName of ["install-meta.json", "source-meta.json", "installation.json"]) {
      const metaPath = path.join(base, metaName);
      try {
        if (!fs.existsSync(metaPath)) continue;
        const parsed = JSON.parse(fs.readFileSync(metaPath, "utf8"));
        if (!parsed || typeof parsed !== "object") continue;
        for (const key of ["sourceDir", "sourcePath", "sourceRepo"] as const) {
          const candidate = parsed[key];
          if (typeof candidate !== "string" || !candidate.trim()) continue;
          const resolved = safeCanonicalPath(candidate.replace(HOME_PREFIX, home), base);
          if (isSourceCheckoutDir(resolved)) return resolved;
        }
      } catch {
        /* ignore unreadable or invalid metadata */
      }
    }
  }

  const sibling = path.join(home, "yunuspi");
  if (isSourceCheckoutDir(sibling)) return safeCanonicalPath(sibling);
  return undefined;
}

export function detectSelfEditContext(
  cwd: string,
  options?: { agentRoot?: string; installRoot?: string; home?: string; allowed?: boolean },
): SelfEditContext {
  const canonicalCwd = safeCanonicalPath(cwd);
  const home = safeCanonicalPath(options?.home ?? homedir());
  const agentRoot = safeCanonicalPath(options?.agentRoot ?? AGENT_ROOT);
  const installRoot = safeCanonicalPath(options?.installRoot ?? HARNESS_ROOT);
  const shareRoot = safeCanonicalPath(path.join(home, ".local/share/yunuspi"));
  const configRoot = safeCanonicalPath(path.join(home, ".config/YunusPi"));

  const checkout = harnessSourceRoot(canonicalCwd);
  let mode: SelfEditMode = "none";
  if (checkout) {
    mode = "source-checkout";
  } else if (containsPath(installRoot, canonicalCwd) || containsPath(agentRoot, canonicalCwd)) {
    mode = "live-install";
  } else if (containsPath(shareRoot, canonicalCwd) || containsPath(configRoot, canonicalCwd)) {
    mode = "runtime-share";
  }

  const sourceRoot = checkout ?? discoverHarnessSourceRoot(canonicalCwd, { agentRoot, installRoot, home });
  let guidance: string | undefined;
  if (mode !== "none") {
    const checkoutRef = sourceRoot ?? "<checkout>";
    const syncCmd = `node scripts/install.mjs --apply or ${path.join(agentRoot, "bin/yunuspi")} update --source ${checkoutRef}`;
    guidance =
      `Self-edit mode=${mode}; sourceRoot=${sourceRoot ?? "not-detected"}; installRoot=${installRoot}. ` +
      `Workflow: edit in source checkout -> build (npm run build:core) -> test -> public-check (node scripts/check-public.mjs) -> sync (${syncCmd}). ` +
      `Caution: avoid breaking live running hooks mid-session.`;
  }

  return {
    mode,
    cwd: canonicalCwd,
    ...(sourceRoot ? { sourceRoot } : {}),
    installRoot,
    agentRoot,
    shareRoot,
    configRoot,
    ...(guidance ? { guidance } : {}),
  };
}

export function selfEditTargetWarning(
  targetPath: string,
  cwd: string,
  options?: { agentRoot?: string; installRoot?: string; home?: string },
): string | undefined {
  const home = safeCanonicalPath(options?.home ?? homedir());
  const agentRoot = safeCanonicalPath(options?.agentRoot ?? AGENT_ROOT);
  const installRoot = safeCanonicalPath(options?.installRoot ?? HARNESS_ROOT);
  const shareRoot = safeCanonicalPath(path.join(home, ".local/share/yunuspi"));

  let resolved: string;
  try {
    resolved = canonicalMutationPath(
      targetPath.replace(/^@/, "").replace(HOME_PREFIX, home),
      cwd,
    );
  } catch {
    return undefined;
  }

  const relativeNonRuntime = (root: string): string | undefined => {
    if (!containsPath(root, resolved)) return undefined;
    const rel = path.relative(root, resolved);
    if (!rel) return undefined;
    const first = rel.split(path.sep)[0];
    if (RUNTIME_DATA_DIRS.has(first)) return undefined;
    return rel;
  };

  const agentRel = relativeNonRuntime(agentRoot);
  const shareRel = agentRel === undefined ? relativeNonRuntime(shareRoot) : undefined;
  if (agentRel === undefined && shareRel === undefined) return undefined;

  const sourceRoot = discoverHarnessSourceRoot(cwd, { agentRoot, installRoot, home });
  if (!sourceRoot || containsPath(sourceRoot, resolved)) return undefined;

  if (agentRel !== undefined) {
    const checkoutTarget = path.join(sourceRoot, "agent", agentRel);
    return `Self-edit warning: ${resolved} is inside live agentRoot (${agentRoot}); edits here will be lost on the next install. Edit ${checkoutTarget} in the source checkout instead, then build, test, and sync.`;
  }

  if (shareRel !== undefined) {
    const checkoutTarget = path.join(sourceRoot, shareRel);
    return `Self-edit warning: ${resolved} is inside runtime shareRoot (${shareRoot}); edits here may be lost on sync. Edit ${checkoutTarget} in the source checkout instead, then build, test, and sync.`;
  }

  return undefined;
}
export function selfMutationDenial(
  target: string,
  cwd: string,
  followLeaf = true,
): string | undefined {
  if (SELF_MUTATION_ALLOWED) return;
  if (rootDiscoveryFailed) return "Blocked: " + discoveryFailure;
  try {
    const resolved = canonicalMutationPath(
      target.replace(/^@/, "").replace(HOME_PREFIX, homedir()),
      cwd,
      followLeaf,
    );
    // Agent-facing memory data stays writable from project sessions: the
    // memory_write tool is the preferred path (locked, stamped), and direct
    // writes are its documented fallback. Memory is runtime data, not harness
    // code/config — everything else under the harness root stays
    // maintenance-only.
    if (containsPath(path.join(AGENT_ROOT, "memory"), resolved))
      return;
    const memoryOverride = process.env.PI_MEMORY_DIR?.trim();
    if (memoryOverride) {
      try {
        if (containsPath(canonicalMutationPath(memoryOverride), resolved))
          return;
      } catch {
        // Unresolvable override falls through to the protected check.
      }
    }
    if (
      PROTECTED_MUTATION_ROOTS.some(
        (root) => containsPath(root, resolved) || containsPath(resolved, root),
      )
    )
      return "Blocked: this session was launched outside the harness maintenance directory. Harness writes require a new human-started session inside the harness root; launching from home or a parent directory, changing cwd, or using a subagent does not grant authority.";
    const stat =
      followLeaf && fs.existsSync(resolved) ? fs.statSync(resolved) : undefined;
    if (stat?.isFile() && stat.nlink > 1 && hasHarnessInode(stat))
      return "Blocked: this file is a hard-link alias of a protected harness file. Use an independent project copy.";
  } catch {
    return "Blocked: unable to safely resolve mutation target.";
  }
}
function hasHarnessInode(target: fs.Stats): boolean {
  const dirs = [...PROTECTED_MUTATION_ROOTS];
  while (dirs.length) {
    const dir = dirs.pop()!;
    try {
      const stat = fs.lstatSync(dir);
      if (stat.isFile() && stat.dev === target.dev && stat.ino === target.ino)
        return true;
      if (!stat.isDirectory()) continue;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    for (const entry of entries) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) dirs.push(file);
      else if (entry.isFile()) {
        let stat: fs.Stats;
        try {
          stat = fs.lstatSync(file);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
          throw error;
        }
        if (stat.dev === target.dev && stat.ino === target.ino) return true;
      }
    }
  }
  return false;
}
const WINDOWS_HARNESS_REFUSAL =
  "This command names the YunusPi harness folder. On Windows commands run without the Linux sandbox, so the harness folder is off limits. No command was started.";
/** Separators folded, case folded, drive letter and `\\?\` prefix dropped: two spellings of one Windows folder compare equal. */
function windowsFolderKey(value: string): string {
  return value
    .replace(/\\/g, "/")
    .replace(/^\/\/[?.]\//, "")
    .replace(/\/{2,}/g, "/")
    .replace(/^[a-z]:(?=\/|$)/i, "")
    .toLowerCase()
    .replace(/\/+$/, "");
}
/** The ways a Windows command line writes the home folder or the agent folder. */
function expandWindowsVariables(text: string, home: string, agent: string): string {
  const withoutDrive = home.replace(/^[a-z]:/i, "");
  return text
    .replace(/%homedrive%%homepath%|%(?:userprofile|home)%|\$\{?env:(?:userprofile|home)\}?|\$\{?(?:home|userprofile)\}?/gi, () => home)
    .replace(/%homepath%|\$\{?env:homepath\}?/gi, () => withoutDrive)
    .replace(/%pi_coding_agent_dir%|\$\{?env:pi_coding_agent_dir\}?/gi, () => agent)
    .replace(/(^|[\s"'=(;|&,])~(?=[\\/]|$|[\s"'])/g, (_match, before: string) => before + home);
}
/** True when a command line names a folder of the harness. The words may spell the folder with either
 * separator, any case, a home variable or `~`, or reach it through `..` from the working directory.
 * A scan of the text cannot stop a command that builds the path at run time; it stops the commands
 * that write it down. */
export function windowsHarnessReference(
  input: { command: string; args: readonly string[]; cwd: string; roots: readonly string[]; home: string; agent: string },
): boolean {
  const needles = [...new Set(input.roots.map(windowsFolderKey).filter((key) => key.length > 2))];
  const boundary = /[a-z0-9._~$%-]/;
  const inside = (key: string) => needles.some((needle) => key === needle || key.startsWith(needle + "/"));
  const names = (text: string): boolean => {
    const key = windowsFolderKey(expandWindowsVariables(text, input.home, input.agent));
    if (needles.some((needle) => {
      for (let at = key.indexOf(needle); at >= 0; at = key.indexOf(needle, at + 1)) {
        const next = key[at + needle.length];
        if (next === undefined || !boundary.test(next)) return true;
      }
      return false;
    })) return true;
    // A token with a separator may climb out of the working directory into the harness.
    return key.split(/[\s"'`;|&<>=,()]+/).some((token) => /[\\/]/.test(token) && inside(windowsFolderKey(path.win32.resolve(input.cwd, token))));
  };
  return [input.command, ...input.args, input.cwd].some(names);
}
/** Every untrusted executable must use this wrapper, not merely commands mentioning .pi. */
export function guardedCommand(
  command: string,
  args: readonly string[],
  options: { gpu?: boolean; readyPipe?: boolean; mountedReady?: boolean; cwd?: string; platform?: NodeJS.Platform } = {},
): { command: string; args: string[]; readyFd?: 3; readyStdoutPrefix?: Buffer } {
  if (SELF_MUTATION_ALLOWED) return { command, args: [...args] };
  if (rootDiscoveryFailed) throw new Error(discoveryFailure);
  const platform = options.platform ?? process.platform;
  if (platform === "win32") {
    // No bubblewrap here: the harness folder is protected by refusing to name it.
    if (windowsHarnessReference({
      command, args, cwd: options.cwd ?? process.cwd(),
      roots: [...new Set([AGENT_ROOT, HARNESS_ROOT, ...PROTECTED_MUTATION_ROOTS])],
      home: process.env.USERPROFILE?.trim() || homedir(), agent: AGENT_ROOT,
    })) throw new Error(WINDOWS_HARNESS_REFUSAL);
    return { command, args: [...args] };
  }
  const readyToken = options.mountedReady ? randomBytes(16).toString("hex") : undefined;
  if (platform === "darwin") {
    if (options.readyPipe)
      throw new Error("The readiness pipe needs the Linux wrapper; macOS commands announce admission on stdout. No command was started.");
    return {
      ...seatbeltCommand([HARNESS_ROOT, ...PROTECTED_MUTATION_ROOTS], command, args, { readyToken }),
      ...(readyToken ? { readyStdoutPrefix: Buffer.from(`\x1e${readyToken}\n`) } : {}),
    };
  }
  if (platform !== "linux")
    throw new Error(
      "Harness write isolation requires Linux bubblewrap or macOS Seatbelt. Use the documented WSL2/Linux VM runtime. No unisolated command was started.",
    );
  return {
    command: "/usr/bin/python3",
    args: [
      "-I",
      path.join(AGENT_ROOT, "scripts/harness-readonly-exec.py"),
      HARNESS_ROOT,
      ...PROTECTED_MUTATION_ROOTS.filter(
        (root) => root !== HARNESS_ROOT,
      ).flatMap((root) => ["--protect", root]),
      // GPU render nodes only for engines that compute on them (Vulkan/GL).
      ...(options.gpu ? ["--gpu"] : []),
      ...(options.readyPipe ? ["--ready-pipe"] : []),
      ...(readyToken ? ["--mounted-ready", readyToken] : []),
      "--",
      command,
      ...args,
    ],
    ...(options.readyPipe ? { readyFd: 3 as const } : {}),
    ...(readyToken ? { readyStdoutPrefix: Buffer.from(`\x1e${readyToken}\n`) } : {}),
  };
}

