import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AuthStorage } from '../core/coding-agent/src/core/auth-storage.js';
import { readCodexCliCredential, withCodexCliLogin } from '../core/coding-agent/src/core/codex-cli-login.js';

const jwt = (exp, accountId) => `h.${Buffer.from(JSON.stringify({ exp, 'https://api.openai.com/auth': { chatgpt_account_id: accountId } })).toString('base64url')}.s`;
const future = Math.floor(Date.now() / 1000) + 86_400;

function setup(t, { codex } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yp-codex-cli-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const codexFile = path.join(dir, 'codex', 'auth.json');
  fs.mkdirSync(path.dirname(codexFile));
  const file = { auth_mode: 'chatgpt', OPENAI_API_KEY: null, tokens: { id_token: 'id-1', access_token: jwt(future, 'acct-1'), refresh_token: 'synthetic-refresh-1', account_id: 'acct-1' }, last_refresh: 'before', ...codex };
  fs.writeFileSync(codexFile, JSON.stringify(file), { mode: 0o600 });
  const own = AuthStorage.create(path.join(dir, 'auth.json'));
  return { dir, codexFile, own, store: withCodexCliLogin(own, { enabled: true, authPath: codexFile }) };
}

test('the Codex CLI login is the openai-codex login while YunusPi holds none', async t => {
  const { store } = setup(t);
  const credential = await store.read('openai-codex');
  assert.equal(credential.type, 'oauth');
  assert.equal(credential.accountId, 'acct-1');
  assert.equal(credential.refresh, 'synthetic-refresh-1');
  assert.equal(credential.expires, future * 1000);
  assert.deepEqual(await store.list(), [{ providerId: 'openai-codex', type: 'oauth' }]);
  assert.equal(await store.read('deepseek'), undefined);
});

test('a login made in YunusPi wins over the Codex CLI one', async t => {
  const { store, own } = setup(t);
  await own.modify('openai-codex', () => ({ type: 'oauth', access: 'synthetic-own-access', refresh: 'synthetic-own-refresh', expires: Date.now() + 1e6, accountId: 'acct-own' }));
  assert.equal((await store.read('openai-codex')).access, 'synthetic-own-access');
  assert.equal((await store.list()).filter(entry => entry.providerId === 'openai-codex').length, 1);
});

test('a renewed token goes back to the Codex file, through a symlink, and is never copied into auth.json', async t => {
  const { dir, codexFile, own, store } = setup(t);
  const link = path.join(dir, 'link.json');
  fs.symlinkSync(codexFile, link);
  const linked = withCodexCliLogin(own, { enabled: true, authPath: link });
  const renewed = { type: 'oauth', access: jwt(future + 3600, 'acct-1'), refresh: 'synthetic-refresh-2', expires: (future + 3600) * 1000, accountId: 'acct-1' };
  const result = await linked.modify('openai-codex', async current => { assert.equal(current.refresh, 'synthetic-refresh-1'); return renewed; });
  assert.equal(result.refresh, 'synthetic-refresh-2');
  const written = JSON.parse(fs.readFileSync(codexFile, 'utf8'));
  assert.equal(written.tokens.refresh_token, 'synthetic-refresh-2');
  assert.equal(written.tokens.id_token, 'id-1');
  assert.equal(written.auth_mode, 'chatgpt');
  assert.notEqual(written.last_refresh, 'before');
  assert.ok(fs.lstatSync(link).isSymbolicLink());
  assert.equal(fs.statSync(codexFile).mode & 0o777, 0o600);
  assert.ok(!fs.existsSync(`${link}.lock`));
  assert.deepEqual(await own.list(), []);
  assert.equal((await store.read('openai-codex')).refresh, 'synthetic-refresh-2');
});

test('a login of another account is stored in YunusPi, not written into the Codex file', async t => {
  const { codexFile, own, store } = setup(t);
  await store.modify('openai-codex', () => ({ type: 'oauth', access: 'synthetic-a', refresh: 'synthetic-b', expires: 1, accountId: 'acct-other' }));
  assert.equal((await own.read('openai-codex')).accountId, 'acct-other');
  assert.equal(JSON.parse(fs.readFileSync(codexFile, 'utf8')).tokens.refresh_token, 'synthetic-refresh-1');
});

test('nothing is adopted from API-key mode, a broken file, or when switched off', async t => {
  const { codexFile, own } = setup(t, { codex: { auth_mode: 'apikey', tokens: undefined } });
  assert.equal(readCodexCliCredential(codexFile), undefined);
  assert.deepEqual(await withCodexCliLogin(own, { enabled: true, authPath: codexFile }).list(), []);
  fs.writeFileSync(codexFile, '{not json');
  assert.equal(readCodexCliCredential(codexFile), undefined);
  const off = setup(t);
  assert.equal(withCodexCliLogin(off.own, { enabled: false, authPath: off.codexFile }), off.own);
});

test('an explicit default auth path adopts the CLI but a separate profile never does', async t => {
  const { dir, codexFile } = setup(t);
  const original = { ...process.env };
  t.after(() => { process.env = original; });
  process.env.HOME = process.env.USERPROFILE = dir;
  process.env.CODEX_HOME = path.dirname(codexFile);
  delete process.env.PI_CODING_AGENT_DIR;
  delete process.env.YUNUSPI_CODEX_CLI_LOGIN;
  const { ModelRuntime } = await import('../core/coding-agent/src/core/model-runtime.js');
  const { getAuthPath } = await import('../core/coding-agent/src/config.js');
  const create = authPath => ModelRuntime.create({ authPath, modelsPath: null, refreshOnCreate: false });
  const runtime = await create(getAuthPath());
  assert.equal((await runtime.checkAuth('openai-codex'))?.type, 'oauth');
  assert.ok(!await (await create(path.join(dir, 'other.json'))).checkAuth('openai-codex'));
  process.env.YUNUSPI_CODEX_CLI_LOGIN = '0';
  assert.ok(!await (await create(getAuthPath())).checkAuth('openai-codex'));
});

test('API-key mode ignores residual tokens and an intervening CLI login wins a refresh race', async t => {
  assert.equal(readCodexCliCredential(setup(t, { codex: { auth_mode: 'apikey' } }).codexFile), undefined);
  const { store, codexFile } = setup(t);
  await assert.rejects(store.modify('openai-codex', current => {
    const raw = JSON.parse(fs.readFileSync(codexFile));
    raw.tokens.refresh_token = 'synthetic-newer-login';
    fs.writeFileSync(codexFile, JSON.stringify(raw));
    return { ...current, refresh: 'late-refresh' };
  }), /changed/);
  assert.equal(readCodexCliCredential(codexFile).refresh, 'synthetic-newer-login');
});
