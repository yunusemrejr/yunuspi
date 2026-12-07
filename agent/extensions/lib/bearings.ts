import { closeSync, existsSync, openSync, readFileSync, readSync, readdirSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { execFileSync } from 'node:child_process';

function isKind(path: string, directory = false): boolean {
  try { const s = statSync(path); return directory ? s.isDirectory() : s.isFile(); } catch { return false; }
}
function prefix(path: string): string {
  let fd: number | undefined;
  // Regular files only: opening a FIFO or a device would block the session.
  if (!isKind(path)) return '';
  try { fd = openSync(path, 'r'); const b = Buffer.alloc(65536); return b.toString('utf8', 0, readSync(fd, b, 0, b.length, 0)); }
  catch { return ''; } finally { if (fd !== undefined) { try { closeSync(fd); } catch {} } }
}

/** Find cache layers that could serve an old site. */
export function cacheLayers(root: string): string[] {
  const file = (p: string) => isKind(join(root, p));
  const dir = (p: string) => isKind(join(root, p), true);
  const ht = prefix(join(root, '.htaccess'));
  const pkg = prefix(join(root, 'package.json'));
  let workflows: string[] = [];
  try { workflows = readdirSync(join(root, '.github/workflows'), { withFileTypes: true }).filter(e => e.isFile() && /\.ya?ml$/i.test(e.name)).slice(0, 10).map(e => prefix(join(root, '.github/workflows', e.name))); } catch {}
  const found: string[] = [];
  if (['wrangler.toml', 'wrangler.json', 'wrangler.jsonc', '_headers', '_routes.json', 'public/_headers', 'public/_routes.json'].some(file) || [ht, pkg, prefix(join(root, 'deploy.sh')), ...workflows].some(s => /cloudflare/i.test(s))) found.push('Cloudflare');
  if (/litespeed/i.test(ht) || dir('wp-content/plugins/litespeed-cache')) found.push('LiteSpeed cache');
  if (['wp-rocket', 'w3-total-cache', 'wp-super-cache', 'wp-fastest-cache', 'autoptimize'].some(p => dir('wp-content/plugins/' + p))) found.push('a WordPress cache plugin');
  if (['', 'public', 'src', 'static', 'app'].some(p => ['sw.js', 'service-worker.js', 'serviceworker.js'].some(n => file(join(p, n)))) || /workbox|vite-plugin-pwa|next-pwa/i.test(pkg)) found.push('a service worker');
  return found;
}
function runGit(args: string[], cwd: string): string | null {
  try { return execFileSync('git', args, { cwd, encoding: 'utf8', timeout: 1500, stdio: ['ignore', 'pipe', 'ignore'] }); } catch { return null; }
}
/** Count commits not yet present on the configured upstream. */
export function unpushedCommits(root: string, run: (args: string[], cwd: string) => string | null = runGit): number | null {
  try { const output = run(['rev-list', '--count', '@{upstream}..HEAD'], root); if (output === null || !/^\d+$/.test(output.trim())) return null; const n = Number(output.trim()); return Number.isSafeInteger(n) ? n : null; } catch { return null; }
}
export interface ReachFacts { root: string | null; remote: string | null; unpushed: number | null; liveSigns: string[]; cacheLayers: string[] }

/** What a deployment from this repository can reach. */
export function liveSigns(root: string, remotes: readonly string[]): string[] {
  const signs = remotes.filter(name => name !== 'origin');
  for (const name of ['deploy.sh', 'wrangler.toml', 'vercel.json', 'netlify.toml', 'firebase.json', 'fly.toml', 'docker-compose.yml', 'docker-compose.yaml', 'compose.yml', 'compose.yaml']) if (existsSync(join(root, name))) signs.push(name);
  try { const scripts = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))?.scripts ?? {}; for (const name of ['deploy', 'publish']) if (scripts[name]) signs.push(`script ${name}`); } catch {}
  if (existsSync(join(root, '.github', 'workflows'))) signs.push('.github/workflows');
  return [...new Set(signs)];
}

/** Make a short repository label without exposing remote credentials. */
export function remoteLabel(url: string | undefined): string | undefined {
  if (!url) return undefined;
  const clean = url.trim().replace(/\.git$/, '').replace(/\/$/, '');
  const scp = /^[^/@]+@[^:]+:(.+)$/.exec(clean);
  const path = scp ? scp[1] : clean.replace(/^[a-z]+:\/\/[^/]+\//i, '');
  const parts = path.split('/').filter(Boolean);
  return parts.length >= 2 ? parts.slice(-2).join('/') : parts[0];
}

/** Collect bounded repository reach facts for the current working directory. */
/** The repository a folder belongs to: the key a project's facts are stored under. One git call. */
export function repoRoot(cwd: string): string | null {
  return runGit(['rev-parse', '--show-toplevel'], cwd)?.trim() || null;
}

export function reachFacts(cwd: string): ReachFacts {
  const root = repoRoot(cwd);
  if (!root) return { root: null, remote: null, unpushed: null, liveSigns: [], cacheLayers: [] };
  const lines = runGit(['remote', '-v'], root)?.trim().split('\n').filter(Boolean) ?? [];
  const urls = new Map<string, string>();
  for (const line of lines) { const [name, rest] = line.split('\t'); if (!urls.has(name)) urls.set(name, rest?.replace(/ \((?:fetch|push)\)(?: \[[^\]]*\])?$/, '') ?? ''); }
  const remotes = [...urls.keys()];
  const remoteName = urls.has('origin') ? 'origin' : remotes[0];
  return { root, remote: remoteName ? remoteLabel(urls.get(remoteName)) ?? null : null, unpushed: unpushedCommits(root), liveSigns: liveSigns(root, remotes), cacheLayers: cacheLayers(root) };
}

/** Recognize spare-copy names while excluding ordinary source files. */
export function looksLikeBackup(path: string): boolean {
  const name = basename(path);
  return /\.(?:bak|orig|old)$|~$/i.test(name) || /^(?:backup[-_]|backup of )/i.test(name) || /(?:-backup|_backup|\.backup|-bak|_bak|-copy|_copy| copy|-old|_old)(?:[-_. ](?:\d+|\d{4}-\d{2}-\d{2}))?(?:\.[a-z0-9]+)*$/i.test(name);
}

function splitCommands(input: string): string[][] {
  const commands: string[][] = [];
  let words: string[] = [], word = '', quote = '', started = false;
  const pushWord = () => { if (started) words.push(word); word = ''; started = false; };
  const pushCommand = () => { pushWord(); if (words.length) commands.push(words); words = []; };
  for (let i = 0; i < input.length; i++) {
    const c = input[i];
    if (quote) {
      if (c === quote) quote = '';
      else if (c === '\\' && quote === String.fromCharCode(34) && i + 1 < input.length && /[\\"$`]/.test(input[i + 1])) word += input[++i];
      else word += c;
      started = true;
    } else if (c === String.fromCharCode(39) || c === String.fromCharCode(34)) { quote = c; started = true; }
    else if (c === '\\' && i + 1 < input.length) { word += input[++i]; started = true; }
    else if (c === ';' || c === '|' || c === '\n' || (c === '&' && input[i + 1] === '&')) { pushCommand(); if ((c === '&' || c === '|') && input[i + 1] === c) i++; }
    else if (/\s/.test(c)) pushWord();
    else { word += c; started = true; }
  }
  if (quote) return [];
  pushCommand();
  return commands;
}

/** Find spare-copy destinations in simple shell copy and archive commands. */
export function backupTargets(command: string): string[] {
  const result: string[] = [];
  for (const [program, ...args] of splitCommands(command)) {
    let target: string | undefined;
    if (program === 'cp' || program === 'rsync' || program === 'zip') {
      const operands = args.filter(arg => !arg.startsWith('-'));
      if (operands.length >= 2) target = program === 'zip' ? operands[0] : operands[operands.length - 1];
    } else if (program === 'tar') {
      let create = false;
      for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (arg === '--create') create = true;
        else if (arg.startsWith('--file=')) target = arg.slice(7);
        else if (arg === '--file') target = args[++i];
        else if (/^-?[a-zA-Z]+$/.test(arg) && (arg.startsWith('-') || i === 0)) {
          const flags = arg.replace(/^-/, '');
          if (flags.includes('c')) create = true;
          if (flags.includes('f')) target = args[++i];
        }
      }
      if (!create) target = undefined;
    }
    if (target && looksLikeBackup(target)) result.push(target);
  }
  return result;
}

/** Inputs to the end-of-run facts note. */
export interface EndFacts {
  changed: boolean; remote: string | null; unpushed: number | null; liveSigns: string[]; publishRan: boolean; cacheLayers: string[]; backups: string[]; signInCopies?: string[]; subagents: number; minutes: number; unanswered: string[];
}
function joinLayers(layers: string[]): string {
  return layers.length < 2 ? layers[0] : layers.slice(0, -1).join(', ') + ' and ' + layers[layers.length - 1];
}
/** Summarize the supplied facts that apply before a report. */
export function endBearings(f: EndFacts): string {
  const signIns = f.signInCopies ?? [];
  if (!f.changed && !f.unanswered.length && !f.backups.length && !signIns.length) return '';
  const lines: string[] = [];
  // First, so the length limit below never drops it.
  if (signIns.length) lines.push(`Copies of browser sign-in stores (cookies or saved passwords) are still on disk: ${signIns.slice(0, 4).join(', ')}${signIns.length > 4 ? ` and ${signIns.length - 4} more` : ''}.`);
  if (f.unpushed !== null && f.unpushed > 0 && f.remote) lines.push(`${f.unpushed} commit${f.unpushed === 1 ? '' : 's'} here ${f.unpushed === 1 ? 'is' : 'are'} not on the branch's upstream yet.`);
  if (f.liveSigns.length && !f.publishRan) lines.push(`No push or deploy ran after the last change (in reach: ${f.liveSigns.slice(0, 3).join(', ')}).`);
  if (f.cacheLayers.length && f.liveSigns.length) lines.push(`A live copy may sit behind ${joinLayers(f.cacheLayers)}: a deployed change can stay invisible until that cache and the browser's are cleared.`);
  if (f.backups.length) lines.push(`Spare copies made in this session are still on disk: ${f.backups.slice(0, 4).join(', ')}${f.backups.length > 4 ? ` and ${f.backups.length - 4} more` : ''}.`);
  if (f.unanswered.length) lines.push(`A question went unanswered (${String.fromCharCode(34)}${f.unanswered[0].slice(0, 90)}${String.fromCharCode(34)}${f.unanswered.length > 1 ? `, and ${f.unanswered.length - 1} more` : ''}): the choice fell to you.`);
  if (f.subagents >= 8 || f.minutes >= 45) lines.push(`This run: ${f.minutes} min${f.subagents ? `, ${f.subagents} subagent${f.subagents === 1 ? '' : 's'}` : ''}.`);
  const header = '[bearings] Before you report, the machine shows:\n';
  const footer = '\nThese are facts, not orders and not permission. For each, either the user asked for it (do it and check it), or it is not wanted (say so in one line), or it needs their word (name it as theirs). A spare copy this session made itself and nobody asked for is its own litter to clear. A choice taken for an unanswered question still owes the full result.';
  const note = () => header + lines.map(line => `- ${line}`).join('\n') + footer;
  while (lines.length && note().length > 900) lines.pop();
  return lines.length ? note() : '';
}
