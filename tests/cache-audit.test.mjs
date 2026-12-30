import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { auditSessionEntries, defaultDesktopTranscriptsDir } from '../agent/scripts/cache-audit.mjs';

const root = path.resolve(import.meta.dirname, '..');

test('cache-audit aggregates cache-miss-v1 entries', () => {
  const result = auditSessionEntries([
    {
      type: 'custom',
      customType: 'cache-miss-v1',
      data: { cause: 'system-prompt-change', rebilledTokens: 1200, usd: 0.015 },
    },
    {
      type: 'custom',
      customType: 'cache-miss-v1',
      data: { cause: 'system-prompt-change', rebilledTokens: 800, usd: 0.01 },
    },
    {
      type: 'custom',
      customType: 'cache-miss-v1',
      data: { cause: 'tool-order-shift', rebilledTokens: 500, usd: 0.005 },
    },
  ]);
  assert.deepEqual(result.missCauses, {
    'system-prompt-change': { count: 2, rebilledTokens: 2000, usd: 0.025 },
    'tool-order-shift': { count: 1, rebilledTokens: 500, usd: 0.005 },
  });
});

test('cache-audit supports --days 0, --all, and scans desktop transcripts dir', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yunuspi-cache-audit-'));
  try {
    const cliDir = path.join(tmp, 'cli-agent', 'sessions');
    const desktopDir = path.join(tmp, 'xdg', 'YunusPi', 'transcripts');
    fs.mkdirSync(cliDir, { recursive: true });
    fs.mkdirSync(desktopDir, { recursive: true });

    const sampleLine = JSON.stringify({
      type: 'message',
      message: {
        role: 'assistant',
        provider: 'anthropic',
        model: 'claude-sonnet-4',
        usage: { input: 100, cacheRead: 900, cacheWrite: 0, output: 50, cost: { total: 0.02 } },
      },
    });
    const missLine = JSON.stringify({
      type: 'custom',
      customType: 'cache-miss-v1',
      data: { cause: 'ttl-expired', rebilledTokens: 400, usd: 0.004 },
    });
    fs.writeFileSync(path.join(cliDir, 'a.jsonl'), `${sampleLine}\n${missLine}\n`);
    fs.writeFileSync(path.join(desktopDir, 'b.jsonl'), `${sampleLine}\n`);

    const env = {
      ...process.env,
      PI_CODING_AGENT_DIR: path.join(tmp, 'cli-agent'),
      XDG_CONFIG_HOME: path.join(tmp, 'xdg'),
    };
    const outAll = JSON.parse(
      execFileSync('node', [path.join(root, 'agent/scripts/cache-audit.mjs'), '--all', '--json'], {
        env,
        encoding: 'utf8',
      }),
    );
    assert.equal(outAll.days, null);
    assert.equal(outAll.files, 2);
    assert.equal(outAll.turns, 2);
    assert.equal(outAll.missCauses['ttl-expired'].count, 1);

    const outZero = JSON.parse(
      execFileSync('node', [path.join(root, 'agent/scripts/cache-audit.mjs'), '--days', '0', '--json'], {
        env,
        encoding: 'utf8',
      }),
    );
    assert.equal(outZero.days, 0);
    assert.equal(typeof defaultDesktopTranscriptsDir(), 'string');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('probe.py sets PR_SET_PDEATHSIG on Linux and yunwiki ignores aborted brief failures', () => {
  const probeSrc = fs.readFileSync(path.join(root, 'agent/extensions/lib/utility-mcp/probe.py'), 'utf8');
  assert.match(probeSrc, /PR_SET_PDEATHSIG/);
  assert.match(probeSrc, /libc\.prctl\(1, 9/);

  const wikiSrc = fs.readFileSync(path.join(root, 'agent/extensions/yunwiki.ts'), 'utf8');
  assert.match(wikiSrc, /else if \(!signal\?\.aborted\) \{\s*briefFailures\+\+;/);
});
