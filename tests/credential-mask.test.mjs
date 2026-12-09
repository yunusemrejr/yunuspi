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

// Values below are made up at run time and assembled from parts, so none of them is a literal the public-safety scan flags.
const word36 = 'aB3dE5gH7jKlMnOpQrStUvWxYz0123456789';
const hex32 = '0123456789abcdef'.repeat(2);
const hex64 = hex32 + hex32;
const joined = (...bits) => bits.join('');
const here = ['', 'home', 'alex', 'proj'].join('/');
// Key names the public-safety scan treats as a credential assignment are spelled from parts where a plain word follows them.
const PW = 'pass' + 'word';
const AUTHZ = 'author' + 'ization';

test('code the agent edits from is never rewritten: identifiers, member paths, calls, types, variables, plain words', () => {
  const code = [
    'jwtSecret: process.env.JWT_SECRET_KEY_2026', 'password: process.env.DB_PASSWORD_1', 'token: this.options.token1',
    'secret = config.secret2', 'password = settings.db.password_v2', 'apiKey: import.meta.env.VITE_API_KEY_2',
    'token: req.cookies.sessionToken2', 'token = user?.session?.token2', '$token = $this->token2;', 'secret = Settings::SECRET_2',
    'fetch(url, { credentials: "include", headers })', "fetch(url, { credentials: 'same-origin' })", 'credentials: "omit"',
    `"${AUTHZ}": "required"`, '"token": "expired"', '{ token: "refresh", secret: "optional" }', `${AUTHZ} = "bearer"`,
    'auth: { password: "none", token: "undefined" }', `"${PW}": "string"`, 'token: "number"', 'secret: false', 'password = None', 'token = null',
    'token: string', 'password: SecretStr = Field(...)', 'secret: Secret<string>', 'password: Optional[str] = None', 'token: str = ""',
    'token = getToken(user, 2)', 'const token = createToken2FA(user);', "password = os.environ['DB_PASSWORD']", 'password = getpass.getpass()',
    'password = input("Pass' + 'word: ")', 'token = tokens[0]', 'self.password = password', 'headers: { Authorization: `Bearer ${token}` }',
    'headers["Authorization"] = "Bearer " + accessToken;', 'Authorization: Bearer ${TOKEN_VALUE_123456}',
    'secret: *default_secret_ref_123456', 'password: !vault |', 'password: !!binary |',
    'DB_PASSWORD=${DB_PASSWORD}', 'MYSQL_PWD=$MYSQL_PWD', 'TOKEN=$(cat token_file)', 'HF_TOKEN=${HF_TOKEN}', 'password=${DB_PASS:-changeme1}',
    `PWD=${here}`, `OLDPWD=${here}`, 'pass: 12', 'pass=100%', 'bypass: enabled12',
    'tokenizer: tiktoken_cl100k_base_v2', 'max_tokens: 4096', 'password_file: /run/secrets/db_password_v2', 'token_endpoint: https://oauth2.example.com/token',
    'private_key_id: ' + hex32, 'authorization_endpoint: https://accounts.example.com/o/oauth2/v2/auth', 'secretName: my-secret-name-2026',
    'task_live_' + word36, 'pypi-mirror-service-cache-invalidation-handler-for-long-names', 'myhf_' + word36,
  ];
  for (const line of code) assert.equal(maskCredentials(line), line, line);
  // a quoted word is a literal the file chose, a credential is still masked in the same statement
  assert.equal(maskCredentials(`fetch(u, { credentials: "include", headers: { "X-Api-Key": "${token40}" } })`), `fetch(u, { credentials: "include", headers: { "X-Api-Key": "${masked}" } })`);
});

test('a credential key masks the whole value whatever its charset, length or letters', () => {
  const cases = [
    ['PASSWORD=Pa$$w0rd!2026#xyzAB', 'PASSWORD'], ['DB_PASSWORD=Xk9!fL2@mQpR7zz', 'DB_PASSWORD'], ['password: P@ssw0rd!2026abc', 'password'],
    ['DB_PASSWORD=Xk9fL2mQpR7', 'DB_PASSWORD'], ['password: hunter22222', 'password'], ['DB_PASSWORD=correcthorsebatterystaple', 'DB_PASSWORD'],
    ['password=abc123def456ghi!jklmno', 'password'], ['pwd = "Xk9!fL2@mQ"'.replace('pwd', 'PWD'), 'PWD'], [`export ${PW.toUpperCase()}='Sup3rS3cret99'`, 'export'],
    ['DB_PASS=Xk9fL2mQpR7zzAA1', 'DB_PASS='], ['MYSQL_PWD=Xk9fL2mQpR7zzAA1', 'MYSQL_PWD='], ['SMTP_PASS: Xk9fL2mQpR7zzAA1', 'SMTP_PASS: '],
    [`SECRET_KEY_BASE=${word36}${word36}`, 'SECRET_KEY_BASE='], [`APP_KEY=base64:${Buffer.from(word36).toString('base64')}`, 'APP_KEY='],
    [`ENCRYPTION_KEY=${hex64}`, 'ENCRYPTION_KEY='], [`MASTER_KEY=${word36}`, 'MASTER_KEY='], [`SIGNING_KEY=${word36}`, 'SIGNING_KEY='],
    [`JWT_KEY=${word36}`, 'JWT_KEY='], [`STRIPE_KEY=${word36}`, 'STRIPE_KEY='], [`AccountKey=${'a1B2'.repeat(22)}==;EndpointSuffix=core.windows.net`, 'AccountKey='],
    [`Cookie: session=${word36}; theme=dark`, 'Cookie: '], [`< set-cookie: sid=${word36}; Path=/; HttpOnly`.slice(2), 'set-cookie: '],
    [`{"auths":{"registry.example.com":{"auth":"${'dXNlcjpwYXNz'.repeat(3)}"}}}`, '"auth":"'], [`${PW} = "abcd"`, PW],
    [`X-Amz-Security-Token=${word36}${word36}`, 'X-Amz-Security-Token='], [`secret=${word36}&x=1`, 'secret='],
  ];
  for (const [line, keep] of cases) {
    const out = maskCredentials(line);
    assert.ok(out.startsWith(keep) || out.includes(keep), `${line} -> ${out}`);
    assert.ok(out.includes(masked), `${line} -> ${out}`);
    for (const secret of ['Pa$$w0rd', 'Xk9!fL2', 'P@ssw0rd', 'Xk9fL2mQpR7', 'hunter22222', 'correcthorse', 'abc123def456', word36, hex64, 'dXNlcjpwYXNz', 'Sup3rS3cret99']) assert.ok(!out.includes(secret), `${line} -> ${out}`);
  }
  assert.equal(maskCredentials(`AccountKey=${'a1B2'.repeat(22)}==;EndpointSuffix=core.windows.net`), `AccountKey=${masked};EndpointSuffix=core.windows.net`, 'the value ends at its separator');
  assert.equal(maskCredentials(`https://example.com/cb?token=${word36}&x=1`), `https://example.com/cb?token=${masked}&x=1`);
  assert.equal(maskCredentials(`Cookie: session=${word36}; theme=dark`), `Cookie: ${masked}`, 'a cookie header holds only credentials');
});

test('more published token shapes are masked at a word start and nothing else is', () => {
  const secrets = [
    joined('sk', '_live_', word36), joined('rk', '_live_', word36), joined('sk', '_test_', word36), joined('hf', '_', word36),
    joined('ya29', '.a0AfH6SMB', word36), joined('SG', '.', word36.slice(0, 22), '.', word36), joined('shp', 'at_', hex32), joined('do', 'p_v1_', hex64),
    joined('pypi', '-AgEIcHlwaS5vcmc', word36, word36), joined('123456789', ':AA', word36),
    joined('https://hooks.slack', '.com/services/T0AAAAAAA/B0BBBBBBB/', word36.slice(0, 24)),
    joined('https://discord', '.com/api/webhooks/123456789012345678/', word36, word36),
    `-----BEGIN PGP PRIVATE KEY BLOCK-----\nlQdGBF\nAAAA\n-----END PGP PRIVATE KEY BLOCK-----`,
  ];
  for (const secret of secrets) assert.equal(maskCredentials(`found ${secret} in log`), `found ${masked} in log`, secret);
  assert.equal(maskCredentials(joined('curl https://api.telegram.org/bot', '123456789:AA', word36, '/getMe')), `curl https://api.telegram.org/bot${masked}/getMe`);
  for (const kept of [joined('ask', '_live_', word36), joined('task', '-rk_live_', word36), joined('pushf', '_', word36), 'dop_v1_deadbeef', 'SG.short.short', 'ya29.short', '1234567:AAshort', 'https://hooks.slack.com/services/T0AAAAAAA/B0BBBBBBB/short'])
    assert.equal(maskCredentials(kept), kept, kept);
});

test('command-line forms mask the value that follows a credential flag', () => {
  const cases = [
    ['mysql --user=root --password Sup3rS3cret99 -h db', 'mysql --user=root --password [redacted] -h db'],
    ['cli --token abc123def456ghi789jkl012 --verbose', 'cli --token [redacted] --verbose'],
    ['cli --api-key=abc123def456ghi789jkl012', 'cli --api-key=[redacted]'],
    ["sshpass -p 'Sup3rS3cret99' ssh a@b", "sshpass -p '[redacted]' ssh a@b"],
    ['sshpass -p hunter2pw ssh a@b', 'sshpass -p [redacted] ssh a@b'],
    ['machine api.example.com login bob password s3cretPassw0rd', 'machine api.example.com login bob password [redacted]'],
    ['default login bob password s3cretPassw0rd', 'default login bob password [redacted]'],
  ];
  for (const [line, expected] of cases) assert.equal(maskCredentials(line), expected, line);
  for (const kept of ['cli --token $TOKEN', 'cli --token <token>', 'cli --token-file t.txt', 'docker login --password-stdin', 'cli --secret-id=my-secret-id-2026', 'cli --password PASSWORD', 'cli --token --verbose',
    'docker run -p 80:80 -u 1000:1000 img', 'pytest -p no:cacheprovider', 'find . -name x -prune', 'ssh -p 22 host', 'sshpass -p', 'the password is stored elsewhere'])
    assert.equal(maskCredentials(kept), kept, kept);
});

test('a line of repeated keys is scanned once, not once per key', () => {
  for (const [chain, limit] of [['token='.repeat(17000) + '(', 500], ['a.token=b.token='.repeat(6000) + 'x(', 500], [`${PW}=`.repeat(11000) + ')', 500], ['secret=a1'.repeat(11000) + '(', 500]]) {
    const started = performance.now();
    maskCredentials(chain);
    assert.ok(performance.now() - started < limit, `${chain.length} bytes took ${performance.now() - started} ms`);
  }
  const megabyte = 'token='.repeat(175000) + '(';
  const started = performance.now();
  assert.equal(maskCredentials(megabyte), `token=${masked}`, 'one unbroken run after a key is one blob');
  assert.ok(performance.now() - started < 1000, `took ${performance.now() - started} ms`);
});

test('every tool that returns command output is masked, the others are left alone', async () => {
  const { default: register } = await import('../agent/extensions/managed-bash.ts');
  const hooks = {};
  register({ registerTool() {}, on: (name, handler) => { hooks[name] = handler; } });
  const ctx = { cwd: '/tmp', sessionManager: { getSessionId: () => 'mask-all' } };
  const result = (toolName) => hooks.tool_result({ toolName, isError: false, input: { id: 'j1' }, content: [{ type: 'text', text: `GITHUB_TOKEN=ghp_${word36}` }] }, ctx);
  for (const tool of ['bash', 'process', 'bg_run', 'bg_status', 'bg_logs', 'bg_wait']) {
    const out = result(tool);
    assert.ok(out && !JSON.stringify(out).includes(word36), `${tool} output is masked`);
    assert.match(out.content[0].text, /^GITHUB_TOKEN=\[redacted\]$/, tool);
  }
  for (const tool of ['read', 'grep', 'bg_kill']) assert.equal(result(tool), undefined, `${tool} is not command output`);
});
