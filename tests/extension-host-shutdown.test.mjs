import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';

test('a closed diagnostic pipe cannot trap the extension host in an error loop', async t => {
  const entry = new URL('../core-rs/host/extension-host.mjs', import.meta.url);
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    await import(${JSON.stringify(entry.href)});
    process.stderr.write("diagnostic");
    setTimeout(() => process.exit(0), 100);
  `], { stdio: 'pipe', timeout: 8000, killSignal: 'SIGKILL' });
  t.after(() => { if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL'); });
  child.stderr.destroy();
  assert.deepEqual(await once(child, 'exit'), [0, null]);
});
