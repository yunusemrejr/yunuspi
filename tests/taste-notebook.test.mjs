import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createTasteNotebook,
  normalizeTasteUrl,
  TasteNotebookError,
  TASTE_FIELDS,
  TASTE_NOTEBOOK_MAX_BYTES,
  TASTE_STALE_DAYS,
} from '../agent/extensions/lib/taste-notebook.ts';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'taste-notebook-test-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));

const FIXED = new Date('2026-12-06T10:00:00.000Z');
const fixedClock = () => new Date(FIXED.getTime());
const freshFile = name => path.join(dir, name);
const codeOf = error => (error instanceof TasteNotebookError ? error.code : undefined);
const TODAY = '2026-12-06';

const source = index => `https://source-${index}.example/`;
const exemplar = (index, overrides = {}) => ({
  url: `https://example.com/work-${index}`,
  what: `Exemplar ${index}: a clear hierarchy and a restrained palette.`,
  ...overrides,
});
const judgment = (overrides = {}) => ({
  field: 'web-marketing',
  strong: ['Editorial display type with one clear focal point'],
  tired: ['Centred floating hero card'],
  exemplars: [exemplar(1), exemplar(2)],
  sources: [source(1), source(2), source(3)],
  ...overrides,
});
const openedFor = input => new Set([...input.exemplars.map(item => item.url), ...input.sources]);
const storedEntry = (checked, overrides = {}) => {
  const { field, ...entry } = judgment(overrides);
  return { checked, ...entry };
};

test('the notebook has exactly the fourteen fixed fields in order', () => {
  assert.deepEqual(TASTE_FIELDS, [
    'web-marketing',
    'product-ui',
    'data-dashboards',
    'mobile-app',
    'brand-identity',
    'illustration-icons',
    'motion-video',
    '3d-spatial',
    'presentations-documents',
    'typography',
    'color',
    'sound-music',
    'copy-voice',
    'games',
  ]);
  assert.equal(TASTE_FIELDS.length, 14);
  assert.equal(TASTE_STALE_DAYS, 30);
});

test('a missing file reads as fourteen stale fields with no warning', () => {
  const notebook = createTasteNotebook({ file: freshFile('missing.json'), now: fixedClock });
  const { fields, warnings } = notebook.read();
  assert.deepEqual(warnings, []);
  assert.equal(fields.length, 14);
  assert.deepEqual(fields.map(field => field.field), [...TASTE_FIELDS]);
  for (const field of fields) {
    assert.deepEqual(field, {
      field: field.field,
      checked: null,
      ageDays: null,
      stale: true,
      strong: [],
      tired: [],
      exemplars: [],
      sources: [],
    });
  }
});

test('record stamps the clock date and read returns the stored judgment', () => {
  const file = freshFile('record.json');
  const notebook = createTasteNotebook({ file, now: fixedClock });
  const input = judgment();
  const { entry, warnings } = notebook.record(input, openedFor(input));
  assert.deepEqual(warnings, []);
  assert.deepEqual(entry, {
    field: 'web-marketing',
    checked: TODAY,
    ageDays: 0,
    stale: false,
    strong: input.strong,
    tired: input.tired,
    exemplars: input.exemplars,
    sources: input.sources,
  });
  assert.deepEqual(notebook.read(['web-marketing']).fields, [entry]);
  const onDisk = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(Object.keys(onDisk), ['version', 'fields']);
  assert.deepEqual(Object.keys(onDisk.fields), ['web-marketing']);
  assert.deepEqual(onDisk.fields['web-marketing'], {
    checked: TODAY,
    strong: input.strong,
    tired: input.tired,
    exemplars: input.exemplars,
    sources: input.sources,
  });
});

test('URLs are normalized to http(s) host and path, and the opened set is normalized too', () => {
  assert.equal(normalizeTasteUrl('HTTPS://Example.COM/a/b?utm=1#top'), 'https://example.com/a/b');
  assert.equal(normalizeTasteUrl(' http://example.com:80/x?y=2#z '), 'http://example.com/x');
  const input = judgment({
    exemplars: [
      exemplar(1, { url: 'HTTPS://Example.com/a?utm=1#top' }),
      exemplar(2, { url: 'https://Example.org/b#section' }),
    ],
  });
  const opened = new Set(['https://example.com/a?utm=1#top', 'https://example.org/b', ...input.sources]);
  const notebook = createTasteNotebook({ file: freshFile('normalize.json'), now: fixedClock });
  const { entry } = notebook.record(input, opened);
  assert.deepEqual(entry.exemplars.map(item => item.url), ['https://example.com/a', 'https://example.org/b']);
});

test('recording a field replaces its entry and leaves other fields alone', () => {
  const notebook = createTasteNotebook({ file: freshFile('replace.json'), now: fixedClock });
  const first = judgment();
  notebook.record(first, openedFor(first));
  const second = judgment({ field: 'product-ui', strong: ['Dense tool chrome that stays calm'] });
  notebook.record(second, openedFor(second));
  const third = judgment({ strong: ['A newer judgment'], tired: [] });
  notebook.record(third, openedFor(third));
  const { fields, warnings } = notebook.read();
  assert.deepEqual(warnings, []);
  assert.equal(fields.length, 14);
  assert.deepEqual(fields.find(field => field.field === 'web-marketing').strong, ['A newer judgment']);
  assert.deepEqual(fields.find(field => field.field === 'product-ui').strong, ['Dense tool chrome that stays calm']);
  assert.equal(fields.filter(field => field.checked === TODAY).length, 2);
});

test('field, count, length, URL and opened-set rules are enforced before writing', () => {
  const file = freshFile('invalid.json');
  const notebook = createTasteNotebook({ file, now: fixedClock });
  const good = judgment();
  const cases = [
    { name: 'unknown field', input: { ...good, field: 'web-sites' }, code: 'invalid_input' },
    { name: 'strong empty', input: { ...good, strong: [] }, code: 'invalid_input' },
    { name: 'strong eleven', input: { ...good, strong: Array.from({ length: 11 }, (_, i) => `s${i}`) }, code: 'invalid_input' },
    { name: 'tired eleven', input: { ...good, tired: Array.from({ length: 11 }, (_, i) => `t${i}`) }, code: 'invalid_input' },
    { name: 'one exemplar', input: { ...good, exemplars: [exemplar(1)] }, code: 'invalid_input' },
    { name: 'nine exemplars', input: { ...good, exemplars: Array.from({ length: 9 }, (_, i) => exemplar(i)) }, code: 'invalid_input' },
    { name: 'two sources', input: { ...good, sources: [source(1), source(2)] }, code: 'invalid_input' },
    { name: 'thirteen sources', input: { ...good, sources: Array.from({ length: 13 }, (_, i) => source(i)) }, code: 'invalid_input' },
    { name: 'long strong item', input: { ...good, strong: ['a'.repeat(241)] }, code: 'invalid_input' },
    { name: 'long what', input: { ...good, exemplars: [exemplar(1, { what: 'b'.repeat(241) }), exemplar(2)] }, code: 'invalid_input' },
    { name: 'non-http exemplar', input: { ...good, exemplars: [exemplar(1, { url: 'javascript:alert(1)' }), exemplar(2)] }, code: 'invalid_input' },
    { name: 'file url source', input: { ...good, sources: ['file:///etc/passwd', source(2), source(3)] }, code: 'invalid_input' },
    { name: 'credential url', input: { ...good, sources: [['https://user', 'secret@example.com/'].join(':'), source(2), source(3)] }, code: 'invalid_input' },
    { name: 'extra payload field', input: { ...good, note: 'extra' }, code: 'invalid_input' },
    { name: 'exemplar not opened', input: good, opened: new Set([good.exemplars[0].url, ...good.sources]), code: 'not_opened' },
    { name: 'sources not opened', input: good, opened: new Set(good.exemplars.map(item => item.url)), code: 'not_opened' },
  ];
  for (const item of cases) {
    assert.throws(() => notebook.record(item.input, item.opened ?? openedFor(good)), error => codeOf(error) === item.code, item.name);
  }
  assert.throws(() => notebook.record(good, ['not a set']), error => codeOf(error) === 'invalid_input');
  assert.throws(
    () => notebook.record({ ...good, field: 'web-sites' }, openedFor(good)),
    error => {
      assert.equal(codeOf(error), 'invalid_input');
      for (const field of TASTE_FIELDS) assert.ok(error.message.includes(field), `unknown-field error names ${field}`);
      return true;
    },
  );
  assert.throws(
    () => notebook.read(['web-sites']),
    error => codeOf(error) === 'invalid_input' && error.message.includes('games'),
  );
  assert.equal(fs.existsSync(file), false, 'every refused record left no file');
});

test('malformed JSON reads as empty with a warning and record repairs it', () => {
  const file = freshFile('broken.json');
  fs.writeFileSync(file, '{"version": 1, "fields": {');
  const notebook = createTasteNotebook({ file, now: fixedClock });
  const reading = notebook.read();
  assert.equal(reading.warnings.length, 1);
  assert.match(reading.warnings[0], /not valid JSON/);
  assert.ok(reading.fields.every(field => field.stale && field.checked === null));
  const input = judgment();
  const { entry, warnings } = notebook.record(input, openedFor(input));
  assert.equal(warnings.length, 1);
  assert.deepEqual(entry.strong, input.strong);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).fields['web-marketing'].checked, TODAY);
});

test('an oversized file is reported as a warning, not an error, and can be replaced', () => {
  const file = freshFile('oversized.json');
  fs.writeFileSync(file, ' '.repeat(TASTE_NOTEBOOK_MAX_BYTES + 1));
  const notebook = createTasteNotebook({ file, now: fixedClock });
  const reading = notebook.read();
  assert.equal(reading.warnings.length, 1);
  assert.match(reading.warnings[0], /over the .* limit/);
  const input = judgment();
  notebook.record(input, openedFor(input));
  assert.ok(fs.statSync(file).size <= TASTE_NOTEBOOK_MAX_BYTES);
});

test('an invalid stored entry is skipped with a warning while valid entries still read', () => {
  const file = freshFile('partial.json');
  const valid = storedEntry('2026-12-01');
  const invalid = { ...valid, exemplars: [{ url: 'javascript:alert(1)', what: 'bad' }] };
  fs.writeFileSync(file, JSON.stringify({ version: 1, fields: { typography: valid, color: invalid } }));
  const notebook = createTasteNotebook({ file, now: fixedClock });
  const { fields, warnings } = notebook.read(['typography', 'color']);
  assert.deepEqual(fields[0].strong, valid.strong);
  assert.equal(fields[1].checked, null);
  assert.equal(fields[1].stale, true);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /color/);
});

test('a field is stale when missing or checked more than thirty days ago', () => {
  const file = freshFile('stale.json');
  fs.writeFileSync(file, JSON.stringify({
    version: 1,
    fields: {
      typography: storedEntry('2026-11-06'),
      color: storedEntry('2026-11-05'),
      'copy-voice': storedEntry('2026-10-01'),
    },
  }));
  const notebook = createTasteNotebook({ file, now: fixedClock });
  const { fields } = notebook.read(['typography', 'color', 'mobile-app', 'copy-voice']);
  assert.deepEqual(fields.map(field => [field.field, field.ageDays, field.stale]), [
    ['typography', 30, false],
    ['color', 31, true],
    ['mobile-app', null, true],
    ['copy-voice', 66, true],
  ]);
});

test('writes are atomic and the file is private', () => {
  const file = freshFile('atomic.json');
  const notebook = createTasteNotebook({ file, now: fixedClock });
  const input = judgment();
  notebook.record(input, openedFor(input));
  assert.deepEqual(fs.readdirSync(dir).filter(name => name.startsWith('.atomic.json')), []);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test('read returns the requested fields in order and deduplicates names', () => {
  const notebook = createTasteNotebook({ file: freshFile('select.json'), now: fixedClock });
  const { fields } = notebook.read(['games', 'color', 'games']);
  assert.deepEqual(fields.map(field => field.field), ['games', 'color']);
});

test('a relative file path is refused and the default clock stamps today', () => {
  assert.throws(() => createTasteNotebook({ file: 'relative/taste.json' }), error => codeOf(error) === 'invalid_input');
  const notebook = createTasteNotebook({ file: freshFile('default-clock.json') });
  const input = judgment();
  const { entry } = notebook.record(input, openedFor(input));
  assert.equal(entry.checked, new Date().toISOString().slice(0, 10));
});

test('record uses the local calendar date', () => {
  const previous = process.env.TZ;
  try {
    process.env.TZ = 'America/Los_Angeles';
    const notebook = createTasteNotebook({ file: freshFile('local-clock.json'), now: () => new Date('2026-12-06T02:00:00Z') });
    const input = judgment();
    assert.equal(notebook.record(input, openedFor(input)).entry.checked, '2026-12-05');
  } finally {
    if (previous === undefined) delete process.env.TZ; else process.env.TZ = previous;
  }
});

test('fourteen maximal entries still fit the 200 KB file cap', () => {
  const file = freshFile('full.json');
  const notebook = createTasteNotebook({ file, now: fixedClock });
  const longUrl = suffix => `https://example.com/${'a'.repeat(215)}${suffix}`;
  for (const [index, field] of TASTE_FIELDS.entries()) {
    const input = {
      field,
      strong: Array.from({ length: 10 }, (_, i) => `Strong ${i}`.padEnd(240, 's')),
      tired: Array.from({ length: 10 }, (_, i) => `Tired ${i}`.padEnd(240, 't')),
      exemplars: Array.from({ length: 8 }, (_, i) => ({
        url: longUrl(`${index}-${i}`),
        what: `What ${i}`.padEnd(240, 'w'),
      })),
      sources: Array.from({ length: 12 }, (_, i) => `https://source.example/${index}-${i}-${'s'.repeat(190)}`),
    };
    notebook.record(input, openedFor(input));
  }
  const { fields, warnings } = notebook.read();
  assert.deepEqual(warnings, []);
  assert.ok(fields.every(field => field.checked === TODAY));
  assert.ok(fs.statSync(file).size <= TASTE_NOTEBOOK_MAX_BYTES);
});
