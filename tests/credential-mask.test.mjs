import test from 'node:test';
import assert from 'node:assert/strict';
import { maskCredentials } from '../agent/extensions/lib/memory-redaction.ts';

// Made up at run time; none of these is a real credential.
const token40 = 'aB3dE5gH7j'.repeat(4);
const account = 'f0e1d2c3b4a5968778695a4b3c2d1e0f';
const masked = '[redacted]';
// Literals the public-safety scan (scripts/check-public.mjs) would flag are assembled from parts.
const pemLine = (edge) => `-----${edge} OPENSSH PRIVATE KEY-----`;
const passphrase = 'correct-horse-9';
const dbUrl = (password) => `${'postgres:/'}/app:${password}@db.internal:5432/main`;

test('a config dump keeps its shape and loses its credential values', () => {
  const dump = JSON.stringify({ accountId: account, apiToken: token40, theme: 'dark', googleOAuth: { clientId: 'client.apps.googleusercontent.com', audience: 'testing' } }, null, 2);
  const out = maskCredentials(dump);
  assert.ok(!out.includes(token40));
  assert.match(out, /"apiToken": "\[redacted\]"/);
  assert.match(out, /"theme": "dark"/);
  assert.ok(out.includes(account), 'an account id identifies, it does not authenticate');
});

test('key names mask their values in env, TOML, YAML and header forms', () => {
  for (const [line, keep] of [
    [`CLOUDFLARE_API_TOKEN=${token40}`, 'CLOUDFLARE_API_TOKEN='],
    [`export OPENAI_API_KEY="${token40}"`, 'export OPENAI_API_KEY="'],
    [`api_token = "${token40}"`, 'api_token = "'],
    [`  password: ${token40}`, '  password: '],
    [`"clientSecret":"${token40}"`, '"clientSecret":"'],
    [`X-Auth-Key: ${account}7`, 'X-Auth-Key: '],
    [`Authorization: Bearer ${token40}`, 'Authorization: '],
    [`-H "Authorization: Basic dXNlcjpwYXNzd29yZA=="`, '-H "Authorization: '],
    [`password = '${passphrase}'`, "password = '"],
  ]) {
    const out = maskCredentials(line);
    assert.ok(out.startsWith(keep) && out.includes(masked), `${line} -> ${out}`);
    assert.ok(!out.includes(token40) && !out.includes('dXNlcjpw') && !out.includes('correct-horse'), out);
  }
});

test('published token prefixes, bearer tokens, JWTs, URL passwords and private keys are masked anywhere', () => {
  const jwt = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxMjM0NTY3ODkwIn0', 'c2lnbmF0dXJlMTIzNDU2'].join('.');
  const samples = [`sk-${token40}`, `ghp_${'aB3dE5gH7j'.repeat(4)}`, `github_pat_${'aB3dE5gH7j'.repeat(4)}`, 'xoxb' + '-1234567890-abcdefghij', 'AKIA' + 'IOSFODNN7EXAMPLE', `AIza${'aB3dE5gH7j'.repeat(3)}aB3dE`, `glpat-${'aB3dE5gH7j'.repeat(2)}`, jwt];
  for (const secret of samples) assert.equal(maskCredentials(`found ${secret} in log`), `found ${masked} in log`, secret);
  assert.equal(maskCredentials(`curl -H 'x: Bearer ${token40}'`), `curl -H 'x: Bearer ${masked}'`);
  assert.equal(maskCredentials(dbUrl('hunter2pw')), dbUrl(masked));
  assert.equal(maskCredentials(`a\n${pemLine('BEGIN')}\nAAAA\nBBBB\n${pemLine('END')}\nb`), `a\n${masked}\nb`);
});

test('ordinary shell output survives: hashes, ids, paths, code and prose', () => {
  const sha = '3a6a6f1d' + 'c4c36fd5054015b71176f5492bd0341024f6b54a'.slice(0, 32);
  const sha256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
  const kept = [
    `commit ${sha}`, `${sha256}  report-page-1.png`, 'request_id=123e4567-e89b-12d3-a456-426614174000',
    ['', 'home', 'alex', 'Desktop', 'clips', 'teaser', 'out', 'teaser-1080x1920-final.mp4'].join('/'),
    '/tmp/task-runner-output-file-for-the-risk-assessment-framework.txt', 'disk-encryption-key-rotation-schedule-document',
    'sha512-' + 'Q2hlY2tzdW0gb2YgYSBwYWNrYWdlIHRhcmJhbGwgaW50ZWdyaXR5IGZpZWxk'.repeat(2),
    'const token = getToken();', 'const token = createToken2FA(user);', "password = os.environ['DB_PASSWORD']",
    'token: string', 'password: SecretStr = Field(...)', '"max_tokens": 4096', 'token_count: 123456789012345',
    'Set CLOUDFLARE_API_TOKEN=your_token_here before running', '"apiKey": "CLOUDFLARE_API_KEY"', 'password: ${DB_PASSWORD}',
    '"token": "<your-token>"', 'secret: changeme', 'Bearer authentication-middleware is mounted', 'author: yunus',
  ];
  for (const line of kept) assert.equal(maskCredentials(line), line, line);
});

test('masking is idempotent and scans a megabyte of word characters in linear time', () => {
  const once = maskCredentials(`apiToken: "${token40}"`);
  assert.equal(maskCredentials(once), once);
  const blob = 'a1B2'.repeat(300000);
  const started = performance.now();
  assert.ok(maskCredentials(`${blob}\npassword=${blob.slice(0, 40)}`).endsWith(`\npassword=${masked}`));
  assert.ok(performance.now() - started < 2000, `took ${performance.now() - started} ms`);
});

test('the managed bash result hook masks bash output and leaves other tools alone', async () => {
  const { default: register } = await import('../agent/extensions/managed-bash.ts');
  const hooks = {};
  register({ registerTool() {}, on: (name, handler) => { hooks[name] = handler; } });
  const config = `{"apiToken":"${token40}","range":"7d"}`;
  const result = hooks.tool_result({ toolName: 'bash', isError: false, input: { command: 'cat config.json' }, content: [{ type: 'text', text: config }, { type: 'image', data: 'AAAA', mimeType: 'image/png' }] }, { cwd: '/tmp', sessionManager: { getSessionId: () => 'mask' } });
  const text = result.content.map((block) => block.text ?? '').join('\n');
  assert.ok(!text.includes(token40));
  assert.match(text, /"apiToken":"\[redacted\]","range":"7d"/);
  assert.match(text, /Credential-like values in this output are shown as \[redacted\]/);
  assert.equal(result.content[1].type, 'image');
  const clean = hooks.tool_result({ toolName: 'bash', isError: false, input: { command: 'ls' }, content: [{ type: 'text', text: 'a.txt\nb.txt' }] }, { cwd: '/tmp', sessionManager: { getSessionId: () => 'mask' } });
  assert.equal(clean?.content?.some((block) => /redacted/.test(block.text ?? '')) ?? false, false);
  const read = hooks.tool_result({ toolName: 'read', isError: false, input: {}, content: [{ type: 'text', text: config }] }, { cwd: '/tmp', sessionManager: { getSessionId: () => 'mask' } });
  assert.ok(!read || read.content.every((block) => !/redacted/.test(block.text ?? '')));
});
