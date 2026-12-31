import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseToolDiff, stripTerminalSequences } from '../desktop/renderer/conversation.mjs';

const read = path => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

test('terminal sequences are stripped, and a hyperlink keeps its label', () => {
  const strip = stripTerminalSequences;
  assert.equal(strip('\x1b]8;;https://ex.com\x07Example\x1b]8;;\x07'), 'Example');
  assert.equal(strip('\x1b]8;;https://ex.com\x1b\\Example\x1b]8;;\x1b\\'), 'Example');
  assert.equal(strip('\x1b]0;window title\x9ctext'), 'text');
  assert.equal(strip('before \x1b]0;never ended'), 'before ');
  assert.equal(strip('\x1b]0;cut\x1b[31mred'), 'red');
  assert.equal(strip('a\x1bPsixel;data\x1b\\b\x1b_apc\x9cc\x1b^pm\x1b\\d\x1bXsos\x1b\\e'), 'abcde');
  assert.equal(strip('a\x1bPunterminated device string'), 'a');
  assert.equal(strip('\x1b[1;31mred\x1b[0m \x9b32mgreen \x1b[2K\x1b[?25l!'), 'red green !');
  assert.equal(strip('\x1b(Bplain\x1b)0 \x1bM\x1b7\x1b8'), 'plain ');
});

test('terminal stripping keeps printable text, tabs and newlines and normalizes carriage returns', () => {
  assert.equal(stripTerminalSequences('a\r\nb\rc\td\né ✓ 日本 😀'), 'a\nbc\td\né ✓ 日本 😀');
  assert.equal(stripTerminalSequences('progress 10%\rprogress 100%\r\n'), 'progress 10%progress 100%\n');
  assert.equal(stripTerminalSequences(undefined), '');
  assert.equal(stripTerminalSequences(null), '');
  assert.equal(stripTerminalSequences(42), '42');
  const plain = 'nothing to strip here\n  indented';
  assert.equal(stripTerminalSequences(plain), plain);
});

test('parseToolDiff reads the numbered form the edit tools write', () => {
  const diff = ['  1 import a', '- 2 const x = 1', '+ 2 const x = 2', '+ 3 const y = 3', '    ...', ' 20 return x', '-21 gone', '+22   indented'].join('\n');
  const parsed = parseToolDiff(diff);
  assert.equal(parsed.added, 3);
  assert.equal(parsed.removed, 2);
  assert.equal(parsed.truncated, false);
  assert.deepEqual(parsed.rows.map(row => row.kind), ['ctx', 'del', 'add', 'add', 'gap', 'ctx', 'del', 'add']);
  assert.deepEqual(parsed.rows[0], { kind: 'ctx', line: '1', text: 'import a' });
  assert.deepEqual(parsed.rows[1], { kind: 'del', line: '2', text: 'const x = 1' });
  assert.deepEqual(parsed.rows[4], { kind: 'gap', line: '', text: '…' });
  assert.deepEqual(parsed.rows[7], { kind: 'add', line: '22', text: '  indented' });
});

test('parseToolDiff reads a standard unified diff and the truncation notice', () => {
  const diff = ['--- a/file.js', '+++ b/file.js', '@@ -1,3 +1,3 @@', ' keep', '-old', '+  new', '\\ No newline at end of file', '[Diff truncated; full diff is retained in session history.]'].join('\n');
  const parsed = parseToolDiff(diff);
  assert.deepEqual(parsed.rows.map(row => row.kind), ['meta', 'meta', 'meta', 'ctx', 'del', 'add', 'meta', 'meta']);
  assert.equal(parsed.added, 1);
  assert.equal(parsed.removed, 1);
  assert.equal(parsed.sourceTruncated, true);
  assert.equal(parsed.truncated, true);
  assert.deepEqual(parsed.rows[5], { kind: 'add', line: '', text: '  new' });
  assert.deepEqual(parsed.rows[3], { kind: 'ctx', line: '', text: 'keep' });
  assert.equal(parsed.rows.at(-1).text.startsWith('[Diff truncated'), true);
});

test('parseToolDiff caps the rows but counts every change, and returns null for nothing to draw', () => {
  const diff = Array.from({ length: 1000 }, (_, index) => index % 2 ? `-${index} old ${index}` : `+${index} new ${index}`).join('\n');
  const parsed = parseToolDiff(diff);
  assert.equal(parsed.rows.length, 400);
  assert.equal(parsed.truncated, true);
  assert.equal(parsed.sourceTruncated, false, 'a row display limit does not make the counts partial');
  assert.equal(parsed.added, 500);
  assert.equal(parsed.removed, 500);
  const cut = parseToolDiff(`${diff}\n[Diff truncated; full diff is retained in session history.]`);
  assert.equal(cut.sourceTruncated, true, 'the source notice still marks partial counts beyond the row display limit');
  assert.equal(cut.rows.length, 400);
  assert.equal(parseToolDiff(diff, 5).rows.length, 5);
  for (const value of ['', undefined, null, 5, 'just a sentence', '[Diff truncated; full diff is retained in session history.]']) assert.equal(parseToolDiff(value), null, String(value));
});

test('parseToolDiff prefers unified headers over numbered heuristics when unified lines start with digits', () => {
  const unified = '--- a/list.txt\n+++ b/list.txt\n@@ -1,2 +1,2 @@\n-100 old\n+200 new\n end\n';
  const parsed = parseToolDiff(unified);
  assert.equal(parsed.added, 1);
  assert.equal(parsed.removed, 1);
  assert.deepEqual(parsed.rows, [
    { kind: 'meta', line: '', text: '--- a/list.txt' },
    { kind: 'meta', line: '', text: '+++ b/list.txt' },
    { kind: 'meta', line: '', text: '@@ -1,2 +1,2 @@' },
    { kind: 'del', line: '', text: '100 old' },
    { kind: 'add', line: '', text: '200 new' },
    { kind: 'ctx', line: '', text: 'end' },
  ]);
});

test('parseToolDiff strips terminal sequences from every line and never builds markup', () => {
  const parsed = parseToolDiff('+ 1 \x1b[31m<img src=x onerror=alert(1)>\x1b[0m\x1b]8;;http://a\x07link\x1b]8;;\x07');
  assert.equal(parsed.rows[0].text, '<img src=x onerror=alert(1)>link');
});

test('the renderer draws tool bodies from text nodes and keeps the quiet look the design asks for', () => {
  const app = read('desktop/renderer/app.js'), conversation = read('desktop/renderer/conversation.mjs');
  assert.doesNotMatch(app, /innerHTML|outerHTML|insertAdjacentHTML/);
  assert.doesNotMatch(conversation, /innerHTML/);
  assert.match(app, /stripTerminalSequences as strip, parseToolDiff/);
  assert.doesNotMatch(app, /x1b\\\[\[0-\?\]/, 'the CSI-only regex is gone');
  assert.doesNotMatch(conversation, /replace\(\/\\x1b\\\[\[0-\?\]/, 'toolTrouble and shortReason use the full stripper');
  for (const token of ["'tool-diff-stat'", "'diff-add'", "'diff-del'", "'tool-body'", "'tool-bar'", "'tool-copy'", "'tool-diff'", "'diff-row'", "'diff-num'", "'diff-sign'", "'diff-code'", "'work-more'"]) assert.ok(app.includes(token), token);
  assert.match(app, /setAttribute\('role', 'region'\)[^\n]*setAttribute\('aria-label', 'File diff'\)/);
  assert.match(app, /typeof api\?\.copyText === 'function' \? api\.copyText\(text\) : navigator\.clipboard\?\.writeText\?\.\(text\)/);
  assert.match(app, /'Copied'/);
  assert.match(app, /'Copy failed'/);
  assert.match(app, /1500/);
  assert.match(app, /Show more steps \(\$\{hidden\} remaining\)/);
  assert.match(app, /Show earlier steps \(\$\{hidden\} hidden\)/);
  assert.ok(app.indexOf("summary.append(stat)") < app.indexOf("element('small', 'tool-time'"), 'the diff count sits before the time');
});

test('a long work block shows its first steps, doubles on request, and forgets the count when folded or gone', () => {
  const app = read('desktop/renderer/app.js');
  assert.match(app, /const WORK_LIMITED_ABOVE = 24, WORK_FIRST_STEPS = 20;/);
  assert.match(app, /workLimit: new Map\(\)/);
  assert.match(app, /\* 2\); renderMessages\(\)/);
  assert.match(app, /if \(!open\) view\.workLimit\.delete\(block\.key\)/);
  assert.match(app, /for \(const key of view\.workLimit\.keys\(\)\) if \(!keep\.has\(key\)\) view\.workLimit\.delete\(key\)/);
});

test('stylesheets add the diff and disclosure rules with design tokens only', () => {
  const base = read('desktop/renderer/styles/base.css'), work = read('desktop/renderer/styles/work.css');
  assert.match(base, /--success:[^\n]*\n  --success-soft: light-dark\(oklch\(\.955 \.032 150\), oklch\(\.29 \.06 155\)\);/);
  for (const selector of ['.tool-diff-stat', '.diff-add', '.diff-del', '.tool-body', '.tool-copy', '.tool-diff', '.diff-row[data-kind="add"]', '.diff-row[data-kind="del"]', '.diff-num', '.diff-code', '.work-more']) assert.ok(work.includes(selector), selector);
  assert.match(work, /\.tool-diff-stat \{[^}]*font: 600[^}]*var\(--font-code\)[^}]*font-variant-numeric: tabular-nums/);
  assert.match(work, /\.diff-row\[data-kind="add"\] \{\s*background: var\(--success-soft\)/);
  assert.match(work, /\.diff-row\[data-kind="del"\] \{\s*background: var\(--danger-soft\)/);
  const added = work.slice(work.indexOf('/* A diff\'s change count'), work.indexOf('pre.tool-output {'));
  assert.doesNotMatch(added, /#[0-9a-f]{3,8}\b|rgba?\(|box-shadow|border-radius: 999|linear-gradient|filter:/i, 'no literal colours, glow, pills or gradients');
});
