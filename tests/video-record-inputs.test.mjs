import test from 'node:test';
import assert from 'node:assert/strict';
import { installVideoReviewEvidence } from '../agent/extensions/lib/video-review-evidence.ts';
import { textPath } from '../agent/extensions/lib/media-process.ts';

// A record call without path or report used to throw `The "paths[1]" argument must be of type string`,
// and the model retried it six times with other argument shapes.
test('video_qa record names a missing path or report instead of a TypeError', async () => {
  const hooks = new Map();
  const ledger = installVideoReviewEvidence({ on: (name, fn) => hooks.set(name, fn), appendEntry() {} });
  const ctx = { cwd: process.cwd(), sessionManager: { getBranch: () => [], getEntries: () => [] } };
  await assert.rejects(ledger.assertVisualReviews({ action: 'record', reviews: [] }, ctx), /record needs path/);
  await assert.rejects(
    ledger.assertVisualReviews({ action: 'record', path: 'take.mp4', reviews: [{ criterion: 'composition', verdict: 'pass' }] }, ctx),
    /needs report: the QA report path/,
  );
});

test('a missing media path is reported as missing, not as a URL', () => {
  assert.throws(() => textPath(undefined), /A file path is required/);
  assert.throws(() => textPath('https://example.com/a.mp4'), /not a URL or protocol/);
  assert.equal(textPath('clip.mp4'), 'clip.mp4');
});

// A motion, sync or audio pass skips the appearance check, so the report path reached inputFile unnamed.
test('record, status and supersede name the missing field in the tool itself', async () => {
  const { videoQa } = await import('../agent/extensions/lib/video-studio.ts');
  const cwd = process.cwd();
  const pass = [{ criterion: 'motion', verdict: 'pass', evidence: 'sequence', note: 'smooth' }];
  await assert.rejects(videoQa({ action: 'record', path: 'take.mp4', reviews: pass }, cwd), /report is required/);
  await assert.rejects(videoQa({ action: 'status', path: 'take.mp4' }, cwd), /report is required/);
  await assert.rejects(videoQa({ action: 'record', report: 'qa.json', reviews: pass }, cwd), /path is required/);
  await assert.rejects(videoQa({ action: 'supersede', path: 'a.mp4', report: 'qa.json' }, cwd), /replacement is required/);
});

// A URL given for a path-like field used to be refused without saying which field held it.
test('a URL in a path field is refused with the field named', async () => {
  const { videoQa } = await import('../agent/extensions/lib/video-studio.ts');
  assert.throws(() => textPath('https://fixmint.cc', 'report'), /report: use a local filesystem path, not a URL or protocol/);
  await assert.rejects(videoQa({ action: 'record', path: 'take.mp4', report: 'https://fixmint.cc/qa.json' }, process.cwd()), /report: use a local filesystem path/);
  await assert.rejects(videoQa({ action: 'status', path: 'https://fixmint.cc/a.mp4', report: 'qa.json' }, process.cwd()), /path: use a local filesystem path/);
  await assert.rejects(videoQa({ action: 'analyze', path: 'https://fixmint.cc/a.mp4' }, process.cwd()), /path: use a local filesystem path/);
});
