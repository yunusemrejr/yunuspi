import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {execFile, spawnSync} from 'node:child_process';
import {pathToFileURL} from 'node:url';
import {promisify} from 'node:util';
import {
  dedupeRecords,
  detectOutline,
  formatPaper,
  formatRecord,
  normalizeId,
  openAlexWorkToRecord,
  parseArxivAtom,
  rebuildAbstract,
  s2PaperToRecord,
  safeFileName,
} from '../agent/skills/research/scripts/papers.mjs';

const root = path.resolve(import.meta.dirname, '..');
const script = path.join(root, 'agent/skills/research/scripts/papers.mjs');
const run = (...args) => spawnSync(process.execPath, [script, ...args], {encoding: 'utf8', timeout: 20000});

const arxivXml = `<?xml version='1.0' encoding='UTF-8'?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:arxiv="http://arxiv.org/schemas/atom">
  <title>arXiv Query: search_query=all:caching</title>
  <entry>
    <id>http://arxiv.org/abs/2410.03456v2</id>
    <title>Dynamic Diffusion Transformer: Caching &amp; Routing
      for &lt;DiT&gt; with &#945; and &#x3b2; &quot;gates&quot;</title>
    <summary>  We study caching &amp; reuse.
      Second line &apos;quoted&apos;.  </summary>
    <published>2024-10-04T14:01:11Z</published>
    <arxiv:journal_ref>ICLR 2025</arxiv:journal_ref>
    <arxiv:primary_category term="cs.CV" scheme="http://arxiv.org/schemas/atom"/>
    <author><name>Wangbo Zhao</name></author>
    <author><name>Yizeng Han</name><arxiv:affiliation>Tsinghua</arxiv:affiliation></author>
    <author><name>Yang You</name></author>
    <arxiv:doi>10.1000/Journal.Mixed.Case</arxiv:doi>
  </entry>
  <entry>
    <id>http://arxiv.org/abs/hep-th/9901001v3</id>
    <title>String Junctions and Their Duals</title>
    <summary>Spectra of heterotic strings.</summary>
    <published>1999-01-01T01:01:10Z</published>
    <arxiv:primary_category term="hep-th" scheme="http://arxiv.org/schemas/atom"/>
    <author><name>Yosuke Imamura</name></author>
  </entry>
</feed>`;

const openAlexWork = {
  id: 'https://openalex.org/W4403920344',
  doi: 'https://doi.org/10.48550/arxiv.2410.03456',
  ids: {openalex: 'https://openalex.org/W4403920344', doi: 'https://doi.org/10.48550/arxiv.2410.03456', arxiv: 'https://arxiv.org/abs/2410.03456'},
  title: 'Dynamic Diffusion Transformer: Caching & Routing',
  publication_year: 2025,
  cited_by_count: 78,
  referenced_works_count: 79,
  authorships: [{author: {display_name: 'Wangbo Zhao'}}, {author: {display_name: 'Yizeng Han'}}],
  primary_location: {source: {display_name: 'International Conference on Learning Representations'}, pdf_url: null},
  best_oa_location: {pdf_url: 'https://proceedings.iclr.cc/paper/2025/file/a44a-Paper.pdf'},
  abstract_inverted_index: {We: [0], study: [1], caching: [2, 5], and: [3], reuse: [4], again: [6]},
};

test('normalizeId canonicalizes arXiv ids from every form', () => {
  const arxiv = id => ({kind: 'arxiv', id});
  assert.deepEqual(normalizeId('2410.03456v2'), arxiv('2410.03456'));
  assert.deepEqual(normalizeId('arxiv:2410.03456'), arxiv('2410.03456'));
  assert.deepEqual(normalizeId('arXiv: 2410.03456v10'), arxiv('2410.03456'));
  assert.deepEqual(normalizeId('https://arxiv.org/abs/2410.03456v2'), arxiv('2410.03456'));
  assert.deepEqual(normalizeId('https://arxiv.org/pdf/2410.03456v2.pdf'), arxiv('2410.03456'));
  assert.deepEqual(normalizeId('http://www.arxiv.org/abs/2410.03456?context=cs'), arxiv('2410.03456'));
  assert.deepEqual(normalizeId('hep-th/9901001'), arxiv('hep-th/9901001'));
  assert.deepEqual(normalizeId('https://arxiv.org/abs/hep-th/9901001v3'), arxiv('hep-th/9901001'));
  assert.deepEqual(normalizeId('math.gt/0309136v2'), arxiv('math.GT/0309136'));
  assert.deepEqual(normalizeId('1706.03762'), arxiv('1706.03762'));
});

test('normalizeId lowercases DOIs, strips URL prefixes and maps arXiv DOIs to arXiv ids', () => {
  const doi = id => ({kind: 'doi', id});
  assert.deepEqual(normalizeId('10.1143/PTP.101.1155'), doi('10.1143/ptp.101.1155'));
  assert.deepEqual(normalizeId('https://doi.org/10.1143/PTP.101.1155'), doi('10.1143/ptp.101.1155'));
  assert.deepEqual(normalizeId('http://dx.doi.org/10.1143/PTP.101.1155'), doi('10.1143/ptp.101.1155'));
  assert.deepEqual(normalizeId('doi:10.1143/PTP.101.1155.'), doi('10.1143/ptp.101.1155'));
  assert.deepEqual(normalizeId('10.48550/arXiv.2410.03456'), {kind: 'arxiv', id: '2410.03456'});
  assert.deepEqual(normalizeId('https://doi.org/10.48550/ARXIV.2410.03456'), {kind: 'arxiv', id: '2410.03456'});
  assert.deepEqual(normalizeId('10.48550/arxiv.hep-th/9901001'), {kind: 'arxiv', id: 'hep-th/9901001'});
});

test('normalizeId recognizes OpenAlex and Semantic Scholar ids and rejects the rest', () => {
  assert.deepEqual(normalizeId('W4403920344'), {kind: 'openalex', id: 'W4403920344'});
  assert.deepEqual(normalizeId('w4403920344'), {kind: 'openalex', id: 'W4403920344'});
  assert.deepEqual(normalizeId('https://openalex.org/W4403920344'), {kind: 'openalex', id: 'W4403920344'});
  assert.deepEqual(normalizeId('https://api.openalex.org/works/W4403920344'), {kind: 'openalex', id: 'W4403920344'});
  const sha = '204e3073870fae3d05bcbc2f6a8e263d9b72e776';
  assert.deepEqual(normalizeId(sha), {kind: 's2', id: sha});
  assert.deepEqual(normalizeId(`https://www.semanticscholar.org/paper/Attention-is-All-you-Need/${sha}`), {kind: 's2', id: sha});
  for (const bad of ['', '  ', 'hello world', 'W12x', '2410.034', 'ftp://arxiv.org/abs/2410.03456', 'https://example.com/paper.pdf', null, undefined]) {
    assert.equal(normalizeId(bad), null, String(bad));
  }
});

test('rebuildAbstract orders words by position and ignores bad input', () => {
  assert.equal(rebuildAbstract(openAlexWork.abstract_inverted_index), 'We study caching and reuse caching again');
  assert.equal(rebuildAbstract({b: [2], a: [0], c: [1]}), 'a c b');
  assert.equal(rebuildAbstract({a: [0], z: [5]}), 'a z');
  assert.equal(rebuildAbstract({a: [0], evil: [1e12, -1, 1.5]}), 'a');
  assert.equal(rebuildAbstract(null), '');
  assert.equal(rebuildAbstract(undefined), '');
  assert.equal(rebuildAbstract('text'), '');
});

test('parseArxivAtom reads entries, decodes entities and normalizes ids', () => {
  const [first, second] = parseArxivAtom(arxivXml);
  assert.equal(first.arxiv, '2410.03456');
  assert.equal(first.title, 'Dynamic Diffusion Transformer: Caching & Routing for <DiT> with \u03b1 and \u03b2 "gates"');
  assert.deepEqual(first.authors, ['Wangbo Zhao', 'Yizeng Han', 'Yang You']);
  assert.equal(first.year, 2024);
  assert.equal(first.venue, 'ICLR 2025');
  assert.equal(first.category, 'cs.CV');
  assert.equal(first.doi, '10.1000/journal.mixed.case');
  assert.equal(first.abstract, "We study caching & reuse. Second line 'quoted'.");
  assert.equal(first.pdf, 'https://arxiv.org/pdf/2410.03456');
  assert.deepEqual(first.sources, ['arxiv']);
  assert.equal(second.arxiv, 'hep-th/9901001');
  assert.equal(second.doi, null);
  assert.equal(second.venue, null);
  assert.equal(second.year, 1999);
  assert.equal(second.rank, 1);
  assert.deepEqual(parseArxivAtom('<feed></feed>'), []);
});

test('parseArxivAtom surfaces an arXiv API error entry', () => {
  const error = '<feed><entry><id>http://arxiv.org/api/errors#incorrect_id_format_for_1234</id><title>Error</title><summary>incorrect id format for 1234</summary></entry></feed>';
  assert.throws(() => parseArxivAtom(error), /arXiv API error: incorrect id format for 1234/);
});

test('openAlexWorkToRecord maps ids, abstract, citations and the open-access pdf', () => {
  const record = openAlexWorkToRecord(openAlexWork, 3);
  assert.equal(record.openalex, 'W4403920344');
  assert.equal(record.arxiv, '2410.03456');
  assert.equal(record.doi, null, 'an arXiv DOI is the arXiv id, not a separate DOI');
  assert.equal(record.cites, 78);
  assert.equal(record.refs, 79);
  assert.equal(record.year, 2025);
  assert.equal(record.venue, 'International Conference on Learning Representations');
  assert.equal(record.pdf, 'https://proceedings.iclr.cc/paper/2025/file/a44a-Paper.pdf');
  assert.equal(record.abstract, 'We study caching and reuse caching again');
  assert.equal(record.rank, 3);
  assert.deepEqual(record.authors, ['Wangbo Zhao', 'Yizeng Han']);
});

test('openAlexWorkToRecord finds an arXiv id in locations and keeps a publisher DOI', () => {
  const record = openAlexWorkToRecord({
    id: 'https://openalex.org/W2041262588',
    doi: 'https://doi.org/10.1143/PTP.101.1155',
    ids: {},
    display_name: 'String Junctions',
    locations: [{landing_page_url: 'https://doi.org/10.1143/ptp.101.1155'}, {landing_page_url: 'https://arxiv.org/abs/hep-th/9901001v3', pdf_url: 'https://arxiv.org/pdf/hep-th/9901001v3'}],
  });
  assert.equal(record.arxiv, 'hep-th/9901001');
  assert.equal(record.doi, '10.1143/ptp.101.1155');
  assert.equal(record.title, 'String Junctions');
  assert.equal(record.cites, null);
  assert.equal(record.abstract, '');
});

test('s2PaperToRecord maps external ids and the open-access pdf', () => {
  const record = s2PaperToRecord({
    paperId: '204e3073870fae3d05bcbc2f6a8e263d9b72e776',
    title: 'Attention Is All You Need',
    year: 2017,
    authors: [{name: 'Ashish Vaswani'}, {name: 'Noam Shazeer'}],
    venue: '',
    citationCount: 130000,
    referenceCount: 41,
    externalIds: {ArXiv: '1706.03762v7', DOI: '10.48550/arXiv.1706.03762'},
    openAccessPdf: {url: 'https://arxiv.org/pdf/1706.03762'},
  }, 2);
  assert.equal(record.s2, '204e3073870fae3d05bcbc2f6a8e263d9b72e776');
  assert.equal(record.arxiv, '1706.03762');
  assert.equal(record.doi, null);
  assert.equal(record.venue, null);
  assert.equal(record.cites, 130000);
  assert.equal(record.rank, 2);
  assert.deepEqual(record.sources, ['s2']);
});

test('dedupeRecords merges the same paper from arXiv and OpenAlex and keeps the best of both', () => {
  const [arxivRecord, hepRecord] = parseArxivAtom(arxivXml);
  const openAlexRecord = openAlexWorkToRecord(openAlexWork, 4);
  const other = openAlexWorkToRecord({id: 'https://openalex.org/W1', title: 'Something unrelated entirely', doi: 'https://doi.org/10.5555/other', cited_by_count: 3});
  const merged = dedupeRecords([arxivRecord, hepRecord, openAlexRecord, other]);
  assert.equal(merged.length, 3);
  const paper = merged[0];
  assert.equal(paper.arxiv, '2410.03456');
  assert.equal(paper.openalex, 'W4403920344');
  assert.equal(paper.cites, 78);
  assert.equal(paper.refs, 79);
  assert.equal(paper.pdf, 'https://arxiv.org/pdf/2410.03456', 'the first record keeps its pdf; the other only fills gaps');
  assert.equal(paper.venue, 'ICLR 2025');
  assert.equal(paper.year, 2024, 'the earliest year wins');
  assert.equal(paper.rank, 0);
  assert.deepEqual(paper.sources, ['arxiv', 'openalex']);
  assert.deepEqual(paper.authors, ['Wangbo Zhao', 'Yizeng Han', 'Yang You']);
  assert.equal(arxivRecord.cites, null, 'inputs are not mutated');
});

test('dedupeRecords matches by DOI and identical title; short titles and conflicting arXiv ids stay apart', () => {
  const base = {sources: ['a'], authors: [], rank: 0};
  const a = {title: 'A Very Specific Paper Title', arxiv: null, doi: '10.1/x', ...base};
  const sameDoi = {title: 'different title entirely here', arxiv: null, doi: '10.1/x', cites: 9, ...base};
  const sameTitle = {title: 'a very specific paper title!', arxiv: null, doi: null, pdf: 'https://x.test/p.pdf', ...base};
  const shortA = {title: 'Related Work', arxiv: null, doi: null, ...base};
  const shortB = {title: 'Related Work', arxiv: null, doi: null, ...base};
  const twinOne = {title: 'A Survey on Large Language Models', arxiv: '2303.18223', doi: null, ...base};
  const twinTwo = {title: 'A Survey on Large Language Models', arxiv: '2312.03863', doi: null, ...base};
  const merged = dedupeRecords([a, sameDoi, sameTitle, shortA, shortB, twinOne, twinTwo]);
  assert.equal(merged.length, 5, 'short titles stay apart; the same title with two different arXiv ids stays apart');
  assert.equal(merged[0].cites, 9);
  assert.equal(merged[0].pdf, 'https://x.test/p.pdf');
});

test('formatRecord prints one compact line and formatPaper the detail view', () => {
  const [record] = parseArxivAtom(arxivXml);
  const line = formatRecord(dedupeRecords([record, openAlexWorkToRecord(openAlexWork)])[0]);
  assert.equal(line.includes('\n'), false);
  assert.match(line, /^2024 \u00b7 Dynamic Diffusion Transformer.* \u00b7 Wangbo Zhao et al\. \u00b7 ICLR 2025 \u00b7 cites 78 \u00b7 arxiv:2410\.03456 doi:10\.1000\/journal\.mixed\.case W4403920344$/);
  assert.match(formatRecord({...record, pdf: 'https://proceedings.iclr.cc/p.pdf'}), / \u00b7 https:\/\/proceedings\.iclr\.cc\/p\.pdf$/);
  const long = formatRecord({...record, title: 'x'.repeat(300)});
  assert.ok(long.length < 400);
  assert.match(long, /x{119}\u2026/);
  assert.match(formatRecord({...record, venue: null}), /arXiv cs\.CV/);
  const many = {...record, authors: Array.from({length: 11}, (_, i) => `Author ${i + 1}`), abstract: 'The abstract.', cites: 5, refs: 7};
  const detail = formatPaper(many, {repo: 'https://github.com/example/repo', stars: 12});
  assert.match(detail, /authors: Author 1, .*Author 8 \+3 more/);
  assert.match(detail, /2024 \u00b7 ICLR 2025 \u00b7 cites 5 \u00b7 refs 7/);
  assert.match(detail, /code: https:\/\/github\.com\/example\/repo \(12 stars\)/);
  assert.match(detail, /\n\nThe abstract\.$/);
  assert.doesNotMatch(formatPaper(many), /code:/);
});

const paperLines = [
  'Dynamic Diffusion Transformer',
  '                 Wangbo Zhao   Yizeng Han',
  '                      Abstract',
  'Diffusion transformers are slow because every step recomputes every layer. We cache.',
  '1  Introduction',
  'We make three contributions:',
  '1. we set lr to 3e-4.',
  '2. Then we train for 100k steps and',
  '   evaluate on ImageNet.',
  '2 Related Work',
  '3 Method',
  '3.1 Cache Routing',
  '  L = E[ || x - f(x) ||^2 ]            (3)',
  '3.2 x = y + z',
  '(4) Training objective',
  '3.2 Training',
  '4 Experiments',
  '          Method        FID     IS',
  '1 0.85 0.91 0.77',
  '2 Baseline 71.3 72.0',
  '3 Ours 12.4 88.1',
  'Results',
  '4.1 Ablation Study',
  '4.2 Comparison with state-of-the-art methods',
  'Table 3 shows that the cache hit rate rises.',
  '5 Discussion and Limitations',
  '\f6 Conclusion',
  'References',
  '[1] A. Author. A paper. 2020.',
  'B.1 Hyperparameters',
  'Appendix C: Proofs',
];

test('detectOutline finds real section headings with their line numbers', () => {
  const found = detectOutline(paperLines.join('\n'));
  const headings = ['Abstract', '1 Introduction', '2 Related Work', '3 Method', '3.1 Cache Routing', '3.2 Training', '4 Experiments', 'Results',
    '4.1 Ablation Study', '4.2 Comparison with state-of-the-art methods', '5 Discussion and Limitations', '6 Conclusion', 'References',
    'B.1 Hyperparameters', 'Appendix C: Proofs'];
  assert.deepEqual(found.map(item => item.heading), headings);
  assert.equal(found[0].line, paperLines.indexOf('                      Abstract') + 1);
  assert.equal(found.find(item => item.heading === '3.2 Training').line, paperLines.indexOf('3.2 Training') + 1);
  assert.equal(found.find(item => item.heading === '6 Conclusion').line, paperLines.indexOf('\f6 Conclusion') + 1);
});

test('detectOutline rejects list items, equations, table rows and prose', () => {
  const decoys = [
    '1. we set lr to 3e-4.',
    '2. Then we train for 100k steps and',
    '  L = E[ || x - f(x) ||^2 ]            (3)',
    '3.2 x = y + z',
    '(4) Training objective',
    '          Method        FID     IS',
    '1 0.85 0.91 0.77',
    '2 Baseline 71.3 72.0',
    '3 Ours 12.4 88.1',
    'Table 3 shows that the cache hit rate rises.',
    'Results are reported in Table 2.',
    'method',
    'results',
    '2.27 FID',
    '5.71 GoogLeNet [44]',
    '4',
    'FLOPs (G)',
    '3.17',
    'Food',
    '4 Experiments . . . . . . . . . . . 12',
    '2024 Conference on Learning Representations',
    '12',
    '',
  ];
  assert.deepEqual(detectOutline(decoys.join('\n')), []);
  assert.deepEqual(detectOutline('III. PROPOSED METHOD\nII. RELATED WORK').map(item => item.heading), ['III. PROPOSED METHOD', 'II. RELATED WORK']);
});

test('detectOutline joins small-caps headings and ignores formula fragments', () => {
  const text = [
    '                  A BSTRACT',
    '1   I NTRODUCTION',
    '3.3   S PATIAL - WISE DYNAMIC T OKEN',
    '4.1   C OMPARISON WITH S TATE - OF - THE -A RT D IFFUSION M ODELS',
    '1       X          Fdynamic',
    'R EFERENCES',
  ].join('\n');
  assert.deepEqual(detectOutline(text), [
    {line: 1, heading: 'ABSTRACT'},
    {line: 2, heading: '1 INTRODUCTION'},
    {line: 3, heading: '3.3 SPATIAL-WISE DYNAMIC TOKEN'},
    {line: 4, heading: '4.1 COMPARISON WITH STATE-OF-THE-ART DIFFUSION MODELS'},
    {line: 6, heading: 'REFERENCES'},
  ]);
});

test('detectOutline reads reading-order text of two-column papers and numbers on their own line', () => {
  const twoColumn = [
    'Deep Residual Learning for Image Recognition',
    'Abstract',
    'Deeper neural networks are more difficult to train.',
    '1. Introduction',
    'Deep convolutional neural networks have led to a series',
    '3.1. Residual Learning',
    'Let us consider H(x) as an underlying mapping',
    'method',
    'top-1 err.',
    '4.1. ImageNet Classification',
    'References',
    '[1] Y. Bengio, P. Simard, and P. Frasconi.',
  ];
  assert.deepEqual(detectOutline(twoColumn.join('\n')).map(item => item.heading),
    ['Abstract', '1. Introduction', '3.1. Residual Learning', '4.1. ImageNet Classification', 'References']);
  const separated = ['1', '', 'I NTRODUCTION', '', 'Diffusion models are', '3.1', '', 'P RELIMINARY', '', 'text', '12', '\fR EFERENCES', '4', '', 'FLOPs (G)', '5', '', 'Hupan Lab', '11.7', '', 'RPN', 'A.1', '', 'T RAINING DETAILS'];
  assert.deepEqual(detectOutline(separated.join('\n')), [
    {line: 1, heading: '1 INTRODUCTION'},
    {line: 6, heading: '3.1 PRELIMINARY'},
    {line: 12, heading: 'REFERENCES'},
    {line: 22, heading: 'A.1 TRAINING DETAILS'},
  ]);
});

test('safeFileName removes path tricks, control characters and excess length', () => {
  assert.equal(safeFileName('../../etc/passwd'), 'etc_passwd');
  assert.equal(safeFileName('a/b\\c'), 'a_b_c');
  assert.equal(safeFileName('ab\u0000c\u001fd\u007fe'), 'abcde');
  assert.equal(safeFileName('hep-th/9901001'), 'hep-th_9901001');
  assert.equal(safeFileName('C:\\Windows\\win.ini'), 'C_Windows_win.ini');
  assert.equal(safeFileName('.hidden.'), 'hidden');
  assert.equal(safeFileName('..'), 'paper');
  assert.equal(safeFileName(''), 'paper');
  assert.equal(safeFileName('nul'), '_nul');
  assert.equal(safeFileName('x'.repeat(500)).length, 80);
  assert.equal(safeFileName('x'.repeat(500), 30).length, 30);
  for (const name of ['../x', 'a/../../b', '/abs/path', '\\\\server\\share', 'a:b*c?d"e<f>g|h']) {
    assert.doesNotMatch(safeFileName(name), /[\\/:*?"<>|]|\.\./, name);
  }
});

test('importing the module prints nothing and does not exit', () => {
  const code = `await import(${JSON.stringify(pathToFileURL(script).href)}); process.stdout.write('imported');`;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', code], {encoding: 'utf8', timeout: 20000});
  assert.equal(result.status, 0);
  assert.equal(result.stdout, 'imported');
  assert.equal(result.stderr, '');
});

test('the CLI prints usage, rejects bad commands and bad input before touching the network', () => {
  const help = run('--help');
  assert.equal(help.status, 0);
  assert.match(help.stdout, /search "<query>"/);
  assert.match(help.stdout, /--json/);
  assert.equal(run().status, 0);
  const unknown = run('frobnicate');
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /unknown command "frobnicate"/);
  assert.equal(unknown.stdout, '');
  const badId = run('paper', 'not an id');
  assert.equal(badId.status, 2);
  assert.match(badId.stderr, /expected an arXiv id.*got "not an id"/);
  assert.match(run('cites', 'W12x').stderr, /expected an arXiv id/);
  assert.match(run('read', 'ftp://example.com/p.pdf').stderr, /http\(s\)/);
  assert.match(run('read', 'file:///etc/passwd').stderr, /http\(s\)/);
  assert.match(run('search', 'x', '--limit', '99').stderr, /--limit expects an integer from 1 to 25, got "99"/);
  assert.match(run('search', 'x', '--since', '23').stderr, /--since expects a four-digit year/);
  assert.match(run('search', 'x', '--source', 'bing').stderr, /--source expects arxiv, openalex, s2 or all/);
  assert.equal(run('search').status, 2);
  assert.equal(run('search', 'x', '--bogus').status, 2);
});

test('search --source s2 without a key skips Semantic Scholar with one stated line', () => {
  const env = {...process.env};
  delete env.S2_API_KEY;
  const result = spawnSync(process.execPath, [script, 'search', 'x', '--source', 's2'], {encoding: 'utf8', timeout: 20000, env});
  assert.equal(result.status, 1);
  assert.equal(result.stderr.trim(), 's2 skipped: no S2_API_KEY');
  assert.equal(result.stdout, '');
});

const runAsync = async (...args) => {
  try {
    return {status: 0, ...(await promisify(execFile)(process.execPath, [script, ...args], {encoding: 'utf8', timeout: 60000}))};
  } catch (error) {
    return {status: error.code, stdout: error.stdout, stderr: error.stderr};
  }
};

const tinyPdf = `%PDF-1.4
1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj
2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj
3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 200]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>endobj
4 0 obj<</Length 41>>stream
BT /F1 18 Tf 20 100 Td (1 Introduction) Tj ET
endstream endobj
5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj
trailer<</Root 1 0 R>>
%%EOF
`;

test('read downloads only real PDFs under the size cap and writes sanitized files', async t => {
  const server = http.createServer((request, response) => {
    if (request.url === '/page') {
      response.writeHead(200, {'content-type': 'text/html'});
      response.end('<html><body>not a pdf</body></html>'.repeat(100));
    } else if (request.url === '/declared') {
      response.writeHead(200, {'content-type': 'application/pdf', 'content-length': String(60 * 1024 * 1024)});
      response.write('%PDF-1.4\n');
    } else if (request.url === '/stream') {
      response.writeHead(200, {'content-type': 'application/pdf'});
      response.write('%PDF-1.4\n');
      const chunk = Buffer.alloc(1024 * 1024, 'a');
      const timer = setInterval(() => response.write(chunk), 1);
      response.on('close', () => clearInterval(timer));
    } else {
      response.writeHead(200, {'content-type': 'application/pdf'});
      response.end(tinyPdf);
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papers-test-'));
  t.after(() => {
    server.closeAllConnections();
    server.close();
    fs.rmSync(dir, {recursive: true, force: true});
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  const html = await runAsync('read', `${base}/page`, '--out', dir);
  assert.equal(html.status, 1);
  assert.match(html.stderr, /expected a PDF, got text\/html without a %PDF header/);
  const declared = await runAsync('read', `${base}/declared`, '--out', dir);
  assert.equal(declared.status, 1);
  assert.match(declared.stderr, /at most 50 MB, content-length is 62914560 bytes/);
  const stream = await runAsync('read', `${base}/stream`, '--out', dir);
  assert.equal(stream.status, 1);
  assert.match(stream.stderr, /at most 50 MB, download passed/);
  assert.deepEqual(fs.readdirSync(dir), [], 'rejected downloads leave no files');

  const ok = await runAsync('read', `${base}/..%2F..%2Fpaper.pdf`, '--out', dir);
  assert.equal(ok.status, 0, ok.stderr);
  const files = fs.readdirSync(dir);
  assert.ok(files.some(name => name.endsWith('.pdf')));
  assert.ok(files.every(name => /^[\w.-]+$/.test(name) && !name.includes('..')), files.join(' '));
  if (spawnSync('pdftotext', ['-v']).error) assert.match(ok.stdout, /needs poppler-utils/);
  else {
    assert.match(ok.stdout, /pages: 1 /);
    assert.match(ok.stdout, /\n {2}1\t1 Introduction\n?$/);
  }
});
