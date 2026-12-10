import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createGrepToolDefinition } from '../core/coding-agent/src/core/tools/grep.js';

const roots = [];
const root = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grep-grouping-'));
  roots.push(dir);
  return dir;
};
const put = (dir, relative, lines) => {
  const file = path.join(dir, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${lines.join('\n')}\n`);
};
const run = async (dir, params) => createGrepToolDefinition(dir).execute('call', params, undefined, undefined, { cwd: dir });
const body = (text) => text.split('\n\n[')[0];
const flat = (file, line, marker, text) => `${file}${marker}${line}${marker} ${text}`;
/** Rebuild the flat `path:line: text` / `path-line- text` rows from grouped output. */
const reconstruct = (text, files) => {
  const rows = [];
  let file = null;
  for (const line of body(text).split('\n')) {
    const header = files.find((candidate) => line === `${candidate}:`);
    if (header !== undefined) {
      file = header;
      continue;
    }
    const row = /^ {2}(\d+)([:|-]) (.*)$/.exec(line);
    if (file !== null && row) {
      rows.push(flat(file, row[1], row[2], row[3]));
      continue;
    }
    file = null;
    rows.push(line);
  }
  return rows;
};
test.after(() => {
  for (const dir of roots) fs.rmSync(dir, { recursive: true, force: true });
});

test('matches from several files are grouped once per file and rebuild flat', async () => {
  const dir = root();
  const files = ['src/alpha.js', 'src/beta.js', 'src/single.js'];
  put(dir, files[0], ['const alpha = 1;', '// alpha note', 'const beta = 2;', 'const alpha = 3;', 'const gamma = alpha;']);
  put(dir, files[1], ['alpha one', 'alpha two', 'other']);
  put(dir, files[2], ['alpha only']);
  const result = await run(dir, { pattern: 'alpha' });
  assert.equal(result.content[0].text, [
    'src/alpha.js:',
    '  1: const alpha = 1;',
    '  2: // alpha note',
    '  4: const alpha = 3;',
    '  5: const gamma = alpha;',
    'src/beta.js:',
    '  1: alpha one',
    '  2: alpha two',
    'src/single.js:1: alpha only',
  ].join('\n'));
  const expected = [
    flat(files[0], 1, ':', 'const alpha = 1;'),
    flat(files[0], 2, ':', '// alpha note'),
    flat(files[0], 4, ':', 'const alpha = 3;'),
    flat(files[0], 5, ':', 'const gamma = alpha;'),
    flat(files[1], 1, ':', 'alpha one'),
    flat(files[1], 2, ':', 'alpha two'),
    flat(files[2], 1, ':', 'alpha only'),
  ];
  assert.deepEqual(reconstruct(result.content[0].text, files), expected);
  assert.ok(result.content[0].text.length < expected.join('\n').length, 'the grouped form is shorter');
});

test('context rows keep their own marker under the file header', async () => {
  const dir = root();
  const file = 'ctx.txt';
  put(dir, file, ['before', 'target here', 'after', 'gap', 'target again', 'after2']);
  const result = await run(dir, { pattern: 'target', context: 1 });
  assert.equal(result.content[0].text, [
    `${file}:`,
    '  1- before',
    '  2: target here',
    '  3- after',
    '  4- gap',
    '  5: target again',
    '  6- after2',
  ].join('\n'));
  assert.deepEqual(reconstruct(result.content[0].text, [file]), [
    flat(file, 1, '-', 'before'),
    flat(file, 2, ':', 'target here'),
    flat(file, 3, '-', 'after'),
    flat(file, 4, '-', 'gap'),
    flat(file, 5, ':', 'target again'),
    flat(file, 6, '-', 'after2'),
  ]);
});

test('paths with colons and spaces survive the header and rebuild', async () => {
  const dir = root();
  const files = ['odd:dir with space/a:b.txt', 'odd:dir with space/c d.txt'];
  put(dir, files[0], ['needle a', 'needle b']);
  put(dir, files[1], ['needle c', 'needle d']);
  const result = await run(dir, { pattern: 'needle' });
  assert.equal(result.content[0].text, [
    `${files[0]}:`,
    '  1: needle a',
    '  2: needle b',
    `${files[1]}:`,
    '  1: needle c',
    '  2: needle d',
  ].join('\n'));
  assert.deepEqual(reconstruct(result.content[0].text, files), [
    flat(files[0], 1, ':', 'needle a'),
    flat(files[0], 2, ':', 'needle b'),
    flat(files[1], 1, ':', 'needle c'),
    flat(files[1], 2, ':', 'needle d'),
  ]);
});

test('one match per file stays flat', async () => {
  const dir = root();
  const files = ['a.js', 'b.js'];
  put(dir, files[0], ['first', 'needle']);
  put(dir, files[1], ['needle', 'last']);
  const result = await run(dir, { pattern: 'needle' });
  assert.equal(result.content[0].text, 'a.js:2: needle\nb.js:1: needle');
  assert.deepEqual(reconstruct(result.content[0].text, files), ['a.js:2: needle', 'b.js:1: needle']);
});

test('a file whose grouped form is not shorter stays flat', async () => {
  const dir = root();
  put(dir, 'a', ['x', 'x']);
  const result = await run(dir, { pattern: 'x' });
  assert.equal(result.content[0].text, 'a:1: x\na:2: x');
});

test('the match limit notice follows grouped rows', async () => {
  const dir = root();
  // One file holds every match: ripgrep searches files in parallel, so which of two files fills the limit first varies.
  put(dir, 'alpha.js', ['alpha one', 'alpha two', 'alpha three', 'alpha four']);
  const result = await run(dir, { pattern: 'alpha', limit: 2 });
  assert.equal(result.content[0].text, [
    'alpha.js:',
    '  1: alpha one',
    '  2: alpha two',
    '',
    '[2 matches limit reached. Use limit=4 for more, or refine pattern]',
  ].join('\n'));
  assert.equal(result.details.matchLimitReached, 2);
  assert.deepEqual(reconstruct(result.content[0].text, ['alpha.js']), ['alpha.js:1: alpha one', 'alpha.js:2: alpha two']);
});

test('byte truncation keeps grouped rows and the spilled form rebuildable', async () => {
  const dir = root();
  const count = 200;
  const long = Array.from({ length: count }, (_, index) => `needle-${index + 1}-${'x'.repeat(600)}`);
  put(dir, 'big.txt', long);
  const result = await run(dir, { pattern: 'needle', limit: count + 100 });
  const text = result.content[0].text;
  try {
    assert.equal(result.details.truncation.truncated, true);
    assert.equal(result.details.linesTruncated, true);
    assert.match(text, /^big\.txt:\n {2}1: needle-1-/);
    assert.match(text, /50\.0KB limit reached\. Full output: /);
    assert.match(text, /Some lines truncated to 500 chars\./);

    const rebuiltTruncated = reconstruct(text, ['big.txt']);
    assert.ok(rebuiltTruncated.length > 0, 'the retained grouped rows rebuild');
    assert.deepEqual(rebuiltTruncated, expected().slice(0, rebuiltTruncated.length));

    const spilled = fs.readFileSync(result.details.fullOutputPath, 'utf8');
    assert.match(spilled, /^big\.txt:\n {2}1: needle-1-/);
    assert.deepEqual(reconstruct(spilled, ['big.txt']), expected());
  } finally {
    if (result.details.fullOutputPath) fs.rmSync(result.details.fullOutputPath, { force: true });
  }

  function expected() {
    return long.map((line, index) =>
      flat('big.txt', index + 1, ':', line.slice(0, 500) + '... [truncated]'),
    );
  }
});

test('a directory whose name starts with two dots keeps its path in the result', async () => {
  const dir = root();
  put(dir, 'tree/..cfg/a.txt', ['needle one']);
  put(dir, 'tree/ok/b.txt', ['needle two']);
  const text = body((await run(dir, { pattern: 'needle', path: 'tree' })).content[0].text);
  assert.match(text, /^\.\.cfg\/a\.txt:1: needle one$/m);
  assert.match(text, /^ok\/b\.txt:1: needle two$/m);
});
