import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// The bearings are facts about where a change must arrive, not instructions to publish it.
const root = path.resolve(import.meta.dirname, '..');
const {
  cacheLayers,
  unpushedCommits,
  looksLikeBackup,
  backupTargets,
  endBearings,
} = await import(pathToFileURL(path.join(root, 'agent/extensions/lib/bearings.ts')).href);

const LAYERS = ['Cloudflare', 'LiteSpeed cache', 'a WordPress cache plugin', 'a service worker'];
const NOTE_START = '[bearings] Before you report, the machine shows:\n- ';
const NOTE_END = '\nThese are facts, not orders and not permission. For each, either the user asked for it (do it and check it), or it is not wanted (say so in one line), or it needs their word (name it as theirs). A spare copy this session made itself and nobody asked for is its own litter to clear. A choice taken for an unanswered question still owes the full result.';
const FACTS = { changed: true, remote: null, unpushed: null, liveSigns: [], publishRan: false, cacheLayers: [], backups: [], subagents: 0, minutes: 0, unanswered: [] };
const facts = (changes) => ({ ...FACTS, ...changes });
const note = (lines) => lines.length === 0 ? '' : `${NOTE_START}${lines.join('\n- ')}${NOTE_END}`;
const join = (items) => items.length === 1 ? items[0] : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;

/** Each detection case gets its own empty directory, removed even if an assertion fails. */
function fixture(t, files = {}, directories = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bearings-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const name of directories) fs.mkdirSync(path.join(dir, name), { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    const target = path.join(dir, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  return dir;
}

function gitResult(stdout, error) {
  return (args, cwd) => {
    assert.deepEqual(args, ['rev-list', '--count', '@{upstream}..HEAD']);
    assert.equal(cwd, '/repo');
    if (error) throw error;
    return stdout;
  };
}

test('cacheLayers: an empty tree has no cache layers', (t) => {
  assert.deepEqual(cacheLayers(fixture(t)), []);
});

test('cacheLayers: each Cloudflare configuration file is a hit', (t) => {
  for (const name of ['wrangler.toml', 'wrangler.json', 'wrangler.jsonc']) {
    assert.deepEqual(cacheLayers(fixture(t, { [name]: '' })), ['Cloudflare'], name);
  }
});

test('cacheLayers: Cloudflare headers and routes files at root and in public are hits', (t) => {
  for (const name of ['_headers', '_routes.json', 'public/_headers', 'public/_routes.json']) {
    assert.deepEqual(cacheLayers(fixture(t, { [name]: '' })), ['Cloudflare'], name);
  }
});

test('cacheLayers: Cloudflare text detection is case-insensitive and limited to 64 KB', (t) => {
  for (const name of ['.htaccess', 'deploy.sh', 'package.json']) {
    assert.deepEqual(cacheLayers(fixture(t, { [name]: 'Deploy with CLOUDFLARE now.' })), ['Cloudflare'], name);
    assert.deepEqual(cacheLayers(fixture(t, { [name]: 'x'.repeat(64 * 1024) + 'cloudflare' })), [], `${name}: past the first 64 KB`);
  }
});

test('cacheLayers: Cloudflare is found across ten workflow files without duplicates or an error', (t) => {
  const files = {};
  for (let i = 0; i < 10; i++) files[`.github/workflows/${String(i).padStart(2, '0')}.yml`] = 'cloudflare';
  files['.github/workflows/00.yaml'] = 'CLOUDFLARE';
  assert.deepEqual(cacheLayers(fixture(t, files)), ['Cloudflare']);
});

test('cacheLayers: LiteSpeed is found in .htaccess or its plugin directory', (t) => {
  assert.deepEqual(cacheLayers(fixture(t, { '.htaccess': 'LiteSpeed Cache' })), ['LiteSpeed cache']);
  assert.deepEqual(cacheLayers(fixture(t, {}, ['wp-content/plugins/litespeed-cache'])), ['LiteSpeed cache']);
  assert.deepEqual(cacheLayers(fixture(t, { '.htaccess': 'x'.repeat(64 * 1024) + 'litespeed' })), []);
});

test('cacheLayers: every named WordPress cache plugin directory is a hit', (t) => {
  for (const plugin of ['wp-rocket', 'w3-total-cache', 'wp-super-cache', 'wp-fastest-cache', 'autoptimize']) {
    assert.deepEqual(cacheLayers(fixture(t, {}, [`wp-content/plugins/${plugin}`])), ['a WordPress cache plugin'], plugin);
  }
  assert.deepEqual(cacheLayers(fixture(t, {}, ['wp-content/plugins/some-other-plugin'])), []);
});

test('cacheLayers: service worker filenames are checked in each stated directory', (t) => {
  for (const directory of ['', 'public', 'src', 'static', 'app']) {
    for (const name of ['sw.js', 'service-worker.js', 'serviceworker.js']) {
      const file = directory ? `${directory}/${name}` : name;
      assert.deepEqual(cacheLayers(fixture(t, { [file]: '' })), ['a service worker'], file);
    }
  }
});

test('cacheLayers: package workbox and PWA plugins imply a service worker', (t) => {
  for (const plugin of ['workbox', 'vite-plugin-pwa', 'next-pwa']) {
    assert.deepEqual(cacheLayers(fixture(t, { 'package.json': `{"devDependencies":{"${plugin}":"1"}}` })), ['a service worker'], plugin);
  }
});

test('cacheLayers: all four layers appear once in the fixed order', (t) => {
  const dir = fixture(t, {
    'wrangler.toml': '',
    '.htaccess': 'litespeed',
    'package.json': 'workbox',
    'public/sw.js': '',
  }, ['wp-content/plugins/wp-rocket']);
  assert.deepEqual(cacheLayers(dir), LAYERS);
  assert.equal(new Set(cacheLayers(dir)).size, 4);
});

test('unpushedCommits: the injected runner receives the exact Git command and returns its count', () => {
  assert.equal(unpushedCommits('/repo', gitResult('7\n')), 7);
  assert.equal(unpushedCommits('/repo', gitResult('0\n')), 0);
});

test('unpushedCommits: no upstream, a null result and Git errors return null', () => {
  assert.equal(unpushedCommits('/repo', gitResult('', new Error('no upstream configured'))), null);
  assert.equal(unpushedCommits('/repo', gitResult('', Object.assign(new Error('fatal'), { status: 128 }))), null);
  assert.equal(unpushedCommits('/repo', () => null), null);
});

test('unpushedCommits: the default runner reports no upstream as null instead of throwing', (t) => {
  assert.equal(unpushedCommits(fixture(t)), null);
});

test('unpushedCommits: malformed Git output returns null rather than a partial count', () => {
  for (const output of ['', 'not a number', '1.5', 'NaN']) {
    assert.equal(unpushedCommits('/repo', gitResult(output)), null, JSON.stringify(output));
  }
});

test('looksLikeBackup: terminal backup extensions and tilde', () => {
  const truthy = [
    'notes.txt.bak', 'config.orig', 'theme.old', 'draft.md~', '/tmp/site.zip.bak',
    'report~', 'archive.tar.gz.orig',
  ];
  for (const name of truthy) assert.equal(looksLikeBackup(name), true, name);
});

test('looksLikeBackup: marked names with optional archive extensions, separators and dates', () => {
  const truthy = [
    'site-backup', 'site_backup', 'site.backup', 'site-bak', 'site_bak',
    'site-copy', 'site_copy', 'site copy', 'site-old', 'site_old',
    'site-backup.zip', 'site_backup.tar', 'site.backup.tar.gz', 'site-bak.tgz', 'site_copy.7z', 'site-old.js', 'database-backup.sql',
    'site-backup-1', 'site_backup_2', 'site-copy.2026-12-06', 'site-old.20261206',
    'backup-site', 'backup_site', 'Backup of site', 'backup-site.tar.gz',
    '/home/user/My Site copy.zip', '/home/user/report_old-2.zip',
  ];
  for (const name of truthy) assert.equal(looksLikeBackup(name), true, name);
});

test('looksLikeBackup: ordinary files, backups directories and nonterminal .old are not spare copies', () => {
  const falsy = [
    'backup.ts', 'backups/index.js', 'restore.js', 'copy.ts', 'old-town.png',
    'README.old.md', 'notes.txt.bak.md', 'site-backup-notes.txt', 'backup',
    'new-file.js', 'src/index.ts', 'package.json', 'a.tar.gz', '2026-12-06.txt',
    'copy-of.js', 'my backup plan.md', 'site-backup-notes.zip',
  ];
  for (const name of falsy) assert.equal(looksLikeBackup(name), false, name);
});

test('backupTargets: cp and rsync destinations, including flags and quoted spaces', () => {
  assert.deepEqual(backupTargets('cp -r assets assets-backup'), ['assets-backup']);
  assert.deepEqual(backupTargets('cp -a one two'), []);
  assert.deepEqual(backupTargets('rsync -a public/ public-old-2'), ['public-old-2']);
  assert.deepEqual(backupTargets('cp "My Files" "My Files-copy"'), ['My Files-copy']);
  assert.deepEqual(backupTargets("cp 'old docs' 'old docs.bak'"), ['old docs.bak']);
});

test('backupTargets: tar create forms use the archive after f or --file', () => {
  assert.deepEqual(backupTargets('tar czf site-backup.tar.gz site'), ['site-backup.tar.gz']);
  assert.deepEqual(backupTargets('tar -c -f site_backup-2.tar site'), ['site_backup-2.tar']);
  assert.deepEqual(backupTargets('tar --create --file=site-old.tar site'), ['site-old.tar']);
  assert.deepEqual(backupTargets('tar cf site.tar site'), [], 'a normal archive name is not a spare copy');
  assert.deepEqual(backupTargets('tar xf site-backup.tar'), [], 'extracting is not making a copy');
  assert.deepEqual(backupTargets('tar tf site.tar'), []);
});

test('backupTargets: zip uses its first non-flag argument as the destination', () => {
  assert.deepEqual(backupTargets('zip -r site-backup.zip public'), ['site-backup.zip']);
  assert.deepEqual(backupTargets('zip -q site-old-20261206.zip .'), ['site-old-20261206.zip']);
  assert.deepEqual(backupTargets('zip public.zip public'), []);
});

test('backupTargets: chained commands are split without splitting quoted separators', () => {
  assert.deepEqual(
    backupTargets('cp -r public public-backup && rsync -a assets "assets copy"; tar czf site-old.tar.gz site | tee build.log'),
    ['public-backup', 'assets copy', 'site-old.tar.gz'],
  );
  assert.deepEqual(backupTargets('cp "a && b" "c ; d-old"\ncp e e-backup'), ['c ; d-old', 'e-backup']);
});

test('backupTargets: plain copies, unknown commands and incomplete shapes return no targets', () => {
  for (const command of ['cp a.txt b.txt', 'cp -r a b', 'echo hello', 'git status', '', 'tar', 'zip', 'cp "unterminated backup']) {
    assert.deepEqual(backupTargets(command), [], command);
  }
});

test('endBearings: no changed files and no carried facts produce an empty note', () => {
  assert.equal(endBearings(facts({})), '');
  assert.equal(endBearings(facts({ changed: false, liveSigns: ['deploy.sh'] })), '');
});

test('endBearings: unpushed commits use singular and plural with the remote name', () => {
  assert.equal(endBearings(facts({ remote: 'origin', unpushed: 1 })), note(["1 commit here is not on the branch's upstream yet."]));
  assert.equal(endBearings(facts({ remote: 'upstream', unpushed: 12 })), note(["12 commits here are not on the branch's upstream yet."]));
  assert.equal(endBearings(facts({ unpushed: 2 })), '', 'a count without a remote cannot name where it is missing');
  assert.equal(endBearings(facts({ remote: 'origin', unpushed: 0 })), '');
  assert.equal(endBearings(facts({ remote: 'origin', unpushed: null })), '');
});

test('endBearings: an undeployed change names at most three live signs', () => {
  assert.equal(
    endBearings(facts({ liveSigns: ['deploy.sh', 'wrangler.toml', 'Dockerfile', 'fly.toml'] })),
    note(['No push or deploy ran after the last change (in reach: deploy.sh, wrangler.toml, Dockerfile).']),
  );
  assert.equal(endBearings(facts({ liveSigns: ['deploy.sh'], publishRan: true })), '');
  assert.equal(endBearings(facts({ liveSigns: ['deploy.sh'], publishRan: false })), note(['No push or deploy ran after the last change (in reach: deploy.sh).']));
});

test('endBearings: cache sentence joins one, two and three layers and needs a live sign', () => {
  const cache = (cacheLayers) => `A live copy may sit behind ${join(cacheLayers)}: a deployed change can stay invisible until that cache and the browser's are cleared.`;
  assert.equal(
    endBearings(facts({ liveSigns: ['deploy.sh'], cacheLayers: ['Cloudflare'] })),
    note(['No push or deploy ran after the last change (in reach: deploy.sh).', cache(['Cloudflare'])]),
  );
  assert.equal(
    endBearings(facts({ liveSigns: ['deploy.sh'], publishRan: true, cacheLayers: ['Cloudflare', 'LiteSpeed cache'] })),
    note([cache(['Cloudflare', 'LiteSpeed cache'])]),
  );
  assert.equal(
    endBearings(facts({ liveSigns: ['deploy.sh'], cacheLayers: ['Cloudflare', 'LiteSpeed cache', 'a service worker'] })),
    note(['No push or deploy ran after the last change (in reach: deploy.sh).', cache(['Cloudflare', 'LiteSpeed cache', 'a service worker'])]),
  );
  assert.equal(endBearings(facts({ cacheLayers: ['Cloudflare'] })), '');
});

test('endBearings: backup paths show the first four and count the rest', () => {
  assert.equal(
    endBearings(facts({ backups: ['a-backup', 'b-old', 'c.zip.bak', 'd~', 'e-old', 'f-old'] })),
    note(['Spare copies made in this session are still on disk: a-backup, b-old, c.zip.bak, d~ and 2 more.']),
  );
  assert.equal(endBearings(facts({ backups: ['a-backup'] })), note(['Spare copies made in this session are still on disk: a-backup.']));
  assert.equal(endBearings(facts({ changed: false, backups: ['a-backup'] })), note(['Spare copies made in this session are still on disk: a-backup.']), 'unchanged work still owes the cleanup');
});

test('endBearings: an unanswered question survives unchanged work and quotes the first clipped question', () => {
  const question = 'Should the migration run against the production database and wait for confirmation before any changes are applied to the live server?';
  assert.equal(question.length > 90, true);
  assert.equal(
    endBearings(facts({ changed: false, unanswered: [question, 'Second question?'] })),
    note([`A question went unanswered (${JSON.stringify(question.slice(0, 90))}, and 1 more): the choice fell to you.`]),
  );
  assert.equal(
    endBearings(facts({ unanswered: ['One question?'] })),
    note(['A question went unanswered ("One question?"): the choice fell to you.']),
  );
});

test('endBearings: a long run reports minutes and plural subagents; zero subagents omits that part', () => {
  assert.equal(endBearings(facts({ subagents: 8, minutes: 12 })), note(['This run: 12 min, 8 subagents.']));
  assert.equal(endBearings(facts({ subagents: 1, minutes: 45 })), note(['This run: 45 min, 1 subagent.']));
  assert.equal(endBearings(facts({ minutes: 45 })), note(['This run: 45 min.']));
  assert.equal(endBearings(facts({ subagents: 7, minutes: 44 })), '');
});

test('endBearings: lines stay in order and the 900-character cap drops lines from the end', () => {
  const backup = 'b'.repeat(120);
  const question = 'x'.repeat(100);
  const lines = [
    "1 commit here is not on the branch's upstream yet.",
    'No push or deploy ran after the last change (in reach: deploy.sh, wrangler.toml, Dockerfile).',
    "A live copy may sit behind Cloudflare, LiteSpeed cache and a service worker: a deployed change can stay invisible until that cache and the browser's are cleared.",
    `Spare copies made in this session are still on disk: ${backup}.`,
    `A question went unanswered (${JSON.stringify(question.slice(0, 90))}): the choice fell to you.`,
    'This run: 90 min, 12 subagents.',
  ];
  const all = endBearings(facts({
    remote: 'origin', unpushed: 1,
    liveSigns: ['deploy.sh', 'wrangler.toml', 'Dockerfile'],
    cacheLayers: ['Cloudflare', 'LiteSpeed cache', 'a service worker'],
    backups: [backup],
    unanswered: [question],
    subagents: 12, minutes: 90,
  }));
  const complete = note(lines);
  assert.ok(complete.length > 900, `the full note is ${complete.length} chars`);
  // The first four lines plus the fixed opening and closing fit; the fifth does not, so the last two go.
  assert.equal(all, note(lines.slice(0, 4)));
  assert.equal(all.length, 890);
  assert.ok(all.length <= 900);
  assert.ok(all.endsWith(NOTE_END));
  assert.ok(!all.includes('A question went unanswered'), 'the fifth line was dropped');
  assert.ok(!all.includes('This run:'), 'the sixth line was dropped first');

  const shorter = endBearings(facts({ remote: 'origin', unpushed: 1, liveSigns: ['deploy.sh'], subagents: 10, minutes: 50 }));
  assert.equal(shorter, note([lines[0], 'No push or deploy ran after the last change (in reach: deploy.sh).', 'This run: 50 min, 10 subagents.']));
  assert.ok(shorter.length <= 900);
});