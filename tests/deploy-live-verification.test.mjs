import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const root = path.resolve(import.meta.dirname, '..');
const agent = [path.join(root, 'agent'), path.resolve(root, '..')].find(p => fs.existsSync(path.join(p, 'extensions/session-hooks.ts')));
const load = p => import(pathToFileURL(path.join(agent, 'extensions', p)));
const { isDeployCommand, isLiveByteVerification, matchHook } = await load('lib/session-hooks.ts');

test('deploy tools are detected only as shell segment commands', () => {
  for (const command of [
    "ls agent; env | grep -i -E 'cloudflare|wrangler|netlify|vercel'",
    'rg vercel src', "ssh host 'ls /srv'", 'bash -c "echo vercel"',
    'echo "run wrangler deploy"',
    'echo "example; vercel --prod"',
    "echo 'example | wrangler deploy'",
    String.raw`echo \; vercel`,
    'true # example; vercel --prod',
    'echo >| vercel',
    'vercel.config.js',
    'echo "rsync -az dist/ deploy@example.com:/var/www"',
    // Pulling from a host, listing it and dry runs deploy nothing.
    'scp deploy@example.com:/var/log/app.log .', 'rsync -az deploy@example.com:/srv/app/ ./backup/ 2>&1',
    'rsync deploy@example.com:/srv/app/', 'rsync -avn dist/ deploy@example.com:/var/www', 'rsync --dry-run dist/ deploy@example.com:/var/www',
    'git push --dry-run prod main', 'git push -n prod main', 'wrangler deploy --dry-run', 'kubectl apply --dry-run=client -f app.yaml',
    'vercel --version', 'vercel -v', 'vercel env pull .env.local', 'vercel logs my-app', 'vercel ls', 'vercel dev',
  ]) {
    assert.equal(isDeployCommand('bash', { command }), false, command);
    assert.equal(matchHook('bash', { command }), null, command);
  }
  for (const command of [
    'vercel', 'true && npx vercel --prod', 'false || pnpm dlx wrangler publish',
    'true; CI=1 npm run vercel', 'true | bunx netlify deploy',
    '(sudo -n wrangler deploy)', 'true\nTOKEN= yarn vercel',
    'LABEL="a; b" vercel', 'npx --yes vercel --prod', 'env CI=1 vercel --prod', 'pnpm exec wrangler deploy',
    "ssh host 'cd /srv/app && vercel --prod'", 'bash -c "wrangler deploy"', 'rsync -az dist/ deploy@example.com:/var/www',
    'rsync -az dist/ deploy@example.com:/var/www --delete 2>&1', 'scp -r dist deploy@example.com:/var/www > upload.log', 'vercel --token t --prod',
    'kubectl apply -n staging -f app.yaml',
  ]) {
    assert.equal(isDeployCommand('bash', { command }), true, command);
    assert.equal(matchHook('bash', { command })?.key, 'deploy-verify-live', command);
  }
});
const { collectVerificationLines } = await load('lib/continuation-notice.ts');
const { default: registerHooks } = await load('session-hooks.ts');

test('live verification means remote bytes compared, not a status probe or a local fetch', () => {
  assert.ok(isDeployCommand('bash', { command: 'git push namecheap main 2>&1 | tail -5' }));
  assert.ok(isLiveByteVerification('bash', { command: 'curl -s https://example.com/assets/me.jpg | sha256sum; sha256sum assets/me.jpg' }));
  assert.ok(isLiveByteVerification('bash', { command: 'curl -sI https://example.com/app.css | grep -i etag' }));
  assert.ok(isLiveByteVerification('http_request', { url: 'https://example.com/app.css' }));
  assert.ok(!isLiveByteVerification('bash', { command: 'curl -s https://example.com/ | grep -c hero' }), 'HTML grep is not a byte comparison');
  assert.ok(!isLiveByteVerification('bash', { command: 'curl -s http://127.0.0.1:8099/app.css | sha256sum' }), 'local server is not production');
  assert.ok(!isLiveByteVerification('http_request', { url: 'http://localhost:3000/' }));
});

test('a successful deploy keeps a verification receipt until live bytes are compared', () => {
  const handlers = new Map();
  registerHooks({ on: (name, handler) => handlers.set(name, handler) });
  const sessionManager = {};
  const ctx = { sessionManager };
  let id = 0;
  const run = (toolName, input, isError = false) => {
    const event = { toolCallId: `c${++id}`, toolName, input, isError, content: [{ type: 'text', text: 'ok' }] };
    handlers.get('tool_call')(event);
    return handlers.get('tool_result')(event, ctx);
  };
  handlers.get('session_start')();
  run('bash', { command: 'git push namecheap main' }, true);
  assert.deepEqual(collectVerificationLines(undefined, sessionManager), [], 'a failed push deployed nothing');
  run('bash', { command: 'git push namecheap main' });
  assert.match(collectVerificationLines(undefined, sessionManager)[0], /deploy: .*not verified live/);
  run('bash', { command: 'curl -s https://example.com/ | grep -c hero' });
  assert.equal(collectVerificationLines(undefined, sessionManager).length, 1, 'status/HTML probes do not clear it');
  run('bash', { command: 'curl -s https://example.com/img/me.jpg | sha256sum' });
  assert.deepEqual(collectVerificationLines(undefined, sessionManager), []);
  run('bash', { command: 'git push namecheap main && curl -s https://example.com/app.js | sha256sum' });
  assert.deepEqual(collectVerificationLines(undefined, sessionManager), [], 'deploy and verify in one call');
  handlers.get('session_shutdown')();
});

test('an older verification cannot acknowledge a deployment completed while it was running', () => {
  const handlers = new Map();
  registerHooks({ on: (name, handler) => handlers.set(name, handler) });
  const sessionManager = {}, ctx = { sessionManager };
  const deploy = (id) => {
    const event = { toolCallId: id, toolName: 'bash', input: { command: 'git push prod main' }, content: [], isError: false };
    handlers.get('tool_call')(event);
    handlers.get('tool_result')(event, ctx);
  };
  handlers.get('session_start')();
  deploy('first');
  const verify = { toolCallId: 'verify-first', toolName: 'bash', input: { command: 'curl -s https://example.com/app.js | sha256sum' }, content: [], isError: false };
  handlers.get('tool_call')(verify);
  deploy('second');
  handlers.get('tool_result')(verify, ctx);
  assert.equal(collectVerificationLines(undefined, sessionManager).length, 1, 'the second deployment still needs its own live verification');
  handlers.get('session_shutdown')();
});

test('a command that only names deploy tools in a quoted grep pattern raises no receipt, a real unverified deploy still does', () => {
  // Replayed from a desktop goal that was refused with "deploy at 13:38 UTC is not verified live" although
  // nothing was deployed: the old catalogue matched the word "vercel" inside the grep pattern.
  const survey = [
    'cd /srv/sites; for d in alpha.example beta.example; do echo "== $d"; ls $d | head -20; cat $d/package.json 2>/dev/null | head -30; done;',
    `echo "== env"; env | grep -i -E 'cloudflare|wrangler|netlify|vercel' | sed 's/=.*/=SET/'`,
  ].join(' ');
  const handlers = new Map();
  registerHooks({ on: (name, handler) => handlers.set(name, handler) });
  const sessionManager = {}, ctx = { sessionManager };
  let id = 0;
  const run = (command, isError = false) => {
    const event = { toolCallId: `c${++id}`, toolName: 'bash', input: { command }, isError, content: [{ type: 'text', text: 'ok' }] };
    handlers.get('tool_call')(event);
    return handlers.get('tool_result')(event, ctx);
  };
  handlers.get('session_start')();
  const result = run(survey);
  assert.ok(!result?.content?.some(part => /\[session-hooks\]/.test(part.text)), 'no deploy guidance is appended');
  assert.deepEqual(collectVerificationLines(undefined, sessionManager), [], 'the goal gate sees no unverified deploy');
  run('scp deploy@example.com:/var/log/app.log . && rsync -avn dist/ deploy@example.com:/var/www && vercel logs my-app');
  assert.deepEqual(collectVerificationLines(undefined, sessionManager), [], 'pulls, dry runs and read-only verbs deploy nothing');
  // True positive in the same session: a real deploy whose live check was skipped is still refused.
  run('rsync -az dist/ deploy@example.com:/var/www --delete 2>&1 | tail -3');
  assert.match(collectVerificationLines(undefined, sessionManager)[0], /deploy: .*not verified live/);
  run('curl -s https://example.com/app.js | sha256sum');
  assert.deepEqual(collectVerificationLines(undefined, sessionManager), [], 'comparing live bytes clears it');
  handlers.get('session_shutdown')();
});
