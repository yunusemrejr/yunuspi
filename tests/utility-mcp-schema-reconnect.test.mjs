import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

test('reconnect rejects a changed server schema and recovers when the catalog matches', async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'utility-schema-'));
  const source = path.resolve(import.meta.dirname, '../agent/extensions/lib');
  const lib = path.join(temp, 'lib');
  fs.mkdirSync(lib);
  fs.copyFileSync(path.join(source, 'utility-client.ts'), path.join(lib, 'utility-client.ts'));
  fs.cpSync(path.join(source, 'utility-mcp'), path.join(lib, 'utility-mcp'), { recursive: true });
  const catalogPath = path.join(lib, 'utility-mcp/catalog.mjs');
  const original = fs.readFileSync(catalogPath, 'utf8');
  const { UtilityClient } = await import(pathToFileURL(path.join(lib, 'utility-client.ts')).href);
  const client = new UtilityClient(temp);
  try {
    await client.start();
    const old = client.child;
    const exit = new Promise(resolve => old.once('exit', resolve));
    old.kill('SIGKILL');
    await exit;
    fs.writeFileSync(catalogPath, original.replace("minLength: 2, maxLength: 256", "minLength: 3, maxLength: 256"));
    await assert.rejects(client.start(), /catalog/i);
    fs.writeFileSync(catalogPath, original);
    await client.start();
    const result = await client.call('workspace_search', { root: '.', query: 'utility', mode: 'path' });
    assert.equal(result.isError, false);
  } finally {
    client.close();
    fs.rmSync(temp, { recursive: true, force: true });
  }
});
