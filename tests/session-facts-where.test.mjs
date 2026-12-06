import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const root = path.resolve(import.meta.dirname, '..');
const { whereLine, sessionFactsText } = await import(pathToFileURL(path.join(root, 'agent/extensions/session-facts.ts')).href);

const git = (cwd, ...args) =>
  execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8', stdio: 'ignore',
    env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' },
  });
const repo = (dir, remotes = []) => {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(dir, 'README.md'), 'x\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'init');
  for (const [name, url] of remotes) git(dir, 'remote', 'add', name, url);
  return dir;
};
const temp = (t, prefix) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test('a git repository at its top level names its remote, branch and uncommitted files', (t) => {
  const dir = repo(path.join(temp(t, 'where-repo-'), 'widget'), [['origin', 'https://github.com/acme/widget.git']]);
  const line = whereLine(dir);
  assert.match(line, /^Where: .*widget is the git repository widget \(remote acme\/widget, branch main, 0 uncommitted files\)\.$/);
  assert.ok(line.length <= 320);
});

test('a subfolder of a repository says so and still names remote and branch', (t) => {
  const base = repo(path.join(temp(t, 'where-sub-'), 'widget'), [['origin', 'git@github.com:acme/widget.git']]);
  const sub = path.join(base, 'src');
  fs.mkdirSync(sub);
  const line = whereLine(sub);
  assert.match(line, /is a subfolder of the git repository widget \(remote acme\/widget, branch main\)\.$/);
});

test('a folder holding several repositories lists them', (t) => {
  const base = temp(t, 'where-many-');
  repo(path.join(base, 'r2'));
  repo(path.join(base, 'r1'));
  const line = whereLine(base);
  assert.match(line, /is a folder holding 2 repositories \(r1, r2\)\.$/);
});

test('the home folder and a plain folder have their own sentence', (t) => {
  const home = temp(t, 'where-home-');
  assert.match(whereLine(home, home), /is the home folder, no project: a general or system task unless the message names a project\.$/);
  const plain = temp(t, 'where-plain-');
  assert.match(whereLine(plain, home), /is a plain folder with no repository\.$/);
});

test('the home folder is the home folder even when repositories sit below it, and dot folders are not projects', (t) => {
  const home = temp(t, 'where-home-repos-');
  repo(path.join(home, 'proj'));
  repo(path.join(home, '.nvm'));
  const line = whereLine(home, home);
  assert.match(line, /is the home folder, no project/);
  assert.doesNotMatch(line, /repositories|\.nvm/);
  const base = temp(t, 'where-dots-');
  repo(path.join(base, 'r1'));
  repo(path.join(base, '.cache-tool'));
  assert.match(whereLine(base, home), /is a folder holding 1 repositories \(r1\)\.$/);
});

// A git that answers where the repository is and fails on everything else stands in for a spent time budget.
const withGit = (t, script, run) => {
  const bin = temp(t, 'where-git-');
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  const saved = process.env.PATH;
  process.env.PATH = `${bin}:${saved}`;
  try { return run(); } finally { process.env.PATH = saved; }
};

test('a git answer that is missing is left out, not printed as none, detached or zero', (t) => {
  const dir = temp(t, 'where-fake-');
  const answers = (extra) => `case "$*" in *--show-toplevel*) echo "${dir}";; *--show-prefix*) echo;; ${extra} *) exit 1;; esac`;
  const none = withGit(t, answers(''), () => whereLine(dir));
  assert.doesNotMatch(none, /remote|branch|detached|uncommitted/);
  assert.match(none, /is the git repository .+\.$/);
  const part = withGit(t, answers('*"remote"*) ;; *--show-current*) echo main;;'), () => whereLine(dir));
  assert.match(part, /\(remote none, branch main\)\./);
  assert.doesNotMatch(part, /uncommitted/);
  const detached = withGit(t, answers('*"remote"*) ;; *--show-current*) ;; *status*) ;;'), () => whereLine(dir));
  assert.match(detached, /\(remote none, branch detached, 0 uncommitted files\)\./);
});

test('the line at a repository root costs three git processes, unpushed commits included', (t) => {
  const dir = temp(t, 'where-count-');
  const log = path.join(dir, 'calls');
  const script = (ab) => `echo "$*" >> "${log}"; case "$*" in *--show-toplevel*) echo "${dir}";; *"remote -v"*) printf 'origin\\tgit@host:o/r.git (fetch)\\n';; *status*) echo '# branch.head main'; echo '# branch.ab ${ab}'; echo '? new';; *) exit 1;; esac`;
  assert.match(withGit(t, script('+0 -0'), () => whereLine(dir)), /\(remote o\/r, branch main, 1 uncommitted files\)\./);
  assert.equal(fs.readFileSync(log, 'utf8').trim().split('\n').length, 3);
  // The ahead count comes from the status that was read anyway.
  assert.match(withGit(t, script('+1 -0'), () => whereLine(dir)), /1 uncommitted files, 1 unpushed commit\)\./);
  assert.match(withGit(t, script('+12 -3'), () => whereLine(dir)), /, 12 unpushed commits\)\./);
});

test('a cache in front of a live system is named, and never without one', (t) => {
  const dir = repo(path.join(temp(t, 'where-cache-'), 'site'), [['origin', 'https://github.com/acme/site.git']]);
  fs.writeFileSync(path.join(dir, '.htaccess'), '<IfModule LiteSpeed>\nCacheLookup on\n</IfModule>\n');
  fs.writeFileSync(path.join(dir, 'sw.js'), '');
  assert.doesNotMatch(whereLine(dir), /behind|Live system/);
  fs.writeFileSync(path.join(dir, 'deploy.sh'), '#!/bin/sh\n# purge cloudflare after upload\n');
  assert.match(whereLine(dir), / Live system in reach: deploy\.sh; a push or deploy from here changes it; behind Cloudflare, LiteSpeed cache and a service worker, so a deployed change can stay hidden until that cache is cleared\.$/);
});

test('the slow-command line follows the Where line', () => {
  const text = sessionFactsText({ now: new Date('2026-11-25T10:00:00Z'), zone: 'UTC', where: 'Where: /p is a plain folder with no repository.', slow: 'Slow here last time: `npm test` 28 min.' });
  assert.match(text, /no repository\.\nSlow here last time: `npm test` 28 min\.$/);
});

test('a production remote and a deploy script add the live-system sentence', (t) => {
  const dir = repo(path.join(temp(t, 'where-live-'), 'shop'), [['origin', 'https://github.com/acme/shop.git'], ['production', 'git@example.com:acme/shop.git']]);
  fs.writeFileSync(path.join(dir, 'deploy.sh'), '#!/bin/sh\n');
  const line = whereLine(dir);
  assert.match(line, / Live system in reach: production, deploy\.sh; a push or deploy from here changes it\.$/);
});

test('the Where line rides with the other session facts', () => {
  const text = sessionFactsText({ now: new Date('2026-11-25T10:00:00Z'), zone: 'UTC', where: 'Where: /p is a plain folder with no repository.' });
  assert.match(text, /\nWhere: \/p is a plain folder with no repository\.$/);
});
