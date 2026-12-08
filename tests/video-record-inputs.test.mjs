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
