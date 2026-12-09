import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { stripTypeScriptTypes } from 'node:module';
import { pathToFileURL } from 'node:url';

process.env.PI_JEV = 'off';
process.env.PI_SUBAGENT_CHILD = '1';
const root = path.resolve(import.meta.dirname, '..');
const agent = path.join(root, 'agent');
const lib = name => import(pathToFileURL(path.join(agent, 'extensions/lib', name)));
const { detectRecklessShellCommand, detectRecklessWrite, formatRecklessWarnings } = await lib('reckless-guard.ts');
const { discoverHarnessSourceRoot, detectSelfEditContext, selfEditTargetWarning } = await lib('self-mutation-guard.ts');
const filename = path.join(agent, 'extensions/filesystem-safety.ts');
const source = fs.readFileSync(filename, 'utf8')
  .replace(/import \{\s*getAgentDir,[\s\S]*?from "@yunuspi\/coding-agent";/, `const getAgentDir=()=>${JSON.stringify(agent)};`)
  .replace(/from "(\.\/?[^"\n]+)"/g, (_, ref) => `from ${JSON.stringify(new URL(ref, pathToFileURL(filename)).href)}`);
const safety = await import('data:text/javascript;base64,' + Buffer.from(stripTypeScriptTypes(source)).toString('base64'));
const secretContents = [
  '-----BEGIN ' + 'RSA PRIVATE KEY-----',
  'API_KEY = "' + 'sk-' + 'Ab12'.repeat(5) + '"',
  'ACCESS_TOKEN = "' + 'ghp_' + 'Ab12'.repeat(5) + '"',
];
const fixture = t => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'yp-reckless-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const markerCheckout = dir => {
  for (const name of ['agent/extensions/lib/self-mutation-guard.ts', 'scripts/install.mjs']) {
    const target = path.join(dir, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, '');
  }
};

test('reckless shell rules detect each form without matching ordinary commands or prose', () => {
  const cases = {
    'hook-bypass': ['git commit --no-verify -m "wip"', 'git commit -n -m "wip"', 'git push --no-verify origin main', 'git commit 2>&1 --no-verify -m "x"', 'git commit --no-verify>&2 -m "x"', 'git \\\n commit --no-verify -m "x"', 'cat <<\\EOF\nhi\nEOF\ngit commit --no-verify -m "x"', 'env -u FOO git commit --no-verify -m "x"'],
    'world-writable-chmod': ['chmod -R 777 ./dist', 'chmod -R -- 777 ./dist', 'sudo chmod -R 777 /srv', 'chmod -R a+rwx ./out', 'chmod -R o+w ./out'],
    'docker-mass-prune': ['docker system prune -a', 'docker system prune -af', 'docker volume prune'],
    'masked-test-failure': ['npm test || true', 'npm test 2>&1 || true', 'npm test &> "/tmp/my log" || true', 'CI="1" npm test || true', 'npm \\\n test || true', 'timeout -s TERM 10 npm test || true', 'node --test tests/foo.test.mjs || :', 'pytest || true', 'cargo test || true', 'go test ./... || true', 'vitest --passWithNoTests', 'jest --passWithNoTests'],
    'mass-inplace-rewrite': ["find src -name '*.ts' -exec sed -i 's/a/b/g' {} +", "find src -name '*.ts' | xargs -0 sed --in-place=.bak 's/a/b/g'", "find src -name '*.ts' | xargs -0I {} sed -i 's/a/b/g' {}", "find src -name '*.ts' | xargs -i sed -i 's/a/b/g' {}", "perl -pi -e 's/a/b/g' src/*.ts", "perl -e '' -pi a.ts b.ts"],
    'process-wide-kill': ['kill -9 -1', 'kill -KILL -1', 'killall -9 node'],
  };
  for (const [id, commands] of Object.entries(cases))
    for (const command of commands) assert.ok(detectRecklessShellCommand(command).some(w => w.id === id), command);
  for (const command of ['git push -n origin main', 'git commit -m "never pass --no-verify"', 'git commit -Cmain -m "msg"', 'git commit -Fnotes.txt', 'echo "chmod -R 777 / && docker system prune -a"', 'rg "|| true" tests/', 'grep -rn "kill -9 -1" docs/', 'find . -print0 | xargs -0 grep sed -i', 'chmod 755 ./bin/run && npm test', "perl -pi -e 's/a/b/' single.ts", "perl -e'print' a.ts b.ts", "perl -Ilib -p -e '' a.ts b.ts", 'cat <<EOF\n  EOF\ngit commit --no-verify\nEOF'])
    assert.deepEqual(detectRecklessShellCommand(command), [], command);
});

test('write warnings honor size, content, test paths and formatting bounds', () => {
  for (const content of ['', ' \n\t']) assert.ok(detectRecklessWrite('src/a.ts', content, { existingBytes: 512 }).some(w => w.id === 'blank-overwrite'));
  assert.deepEqual(detectRecklessWrite('src/a.ts', '', { existingBytes: 511 }), []);
  assert.deepEqual(detectRecklessWrite('src/a.ts', 'content', { existingBytes: 512 }), []);
  for (const content of secretContents) {
    assert.ok(detectRecklessWrite('src/config.ts', content).some(w => w.id === 'hardcoded-secret'));
    for (const name of ['src/config.test.ts', 'tests/fixtures/sample.ts']) assert.deepEqual(detectRecklessWrite(name, content), []);
  }
  const warnings = detectRecklessWrite('src/a.ts', '', { existingBytes: 512 });
  assert.equal(formatRecklessWarnings([]), '');
  assert.match(formatRecklessWarnings(warnings), /\[Reckless-Action Warning\]/);
  for (const max of [0, 1, 3, 30, 100, 480]) assert.ok(formatRecklessWarnings(warnings, max).length <= max);
});

test('self-edit context discovers source and distinguishes checkout, install, share and unrelated projects', t => {
  const dir = fixture(t), home = path.join(dir, 'home'), checkout = path.join(dir, 'checkout');
  const installRoot = path.join(dir, 'install'), agentRoot = path.join(dir, 'agent');
  const opts = { home, installRoot, agentRoot };
  markerCheckout(checkout);
  for (const dir of [home, installRoot, agentRoot]) fs.mkdirSync(dir, { recursive: true });
  assert.equal(discoverHarnessSourceRoot(path.join(checkout, 'src'), opts), checkout);
  const sourceContext = detectSelfEditContext(path.join(checkout, 'src'), opts);
  assert.equal(sourceContext.mode, 'source-checkout');
  for (const name of ['install-meta.json', 'source-meta.json', 'installation.json']) {
    const meta = path.join(agentRoot, name);
    fs.writeFileSync(meta, JSON.stringify({ sourceDir: checkout }));
    for (const cwd of [path.join(agentRoot, 'extensions'), path.join(installRoot, 'bin')]) {
      assert.equal(discoverHarnessSourceRoot(cwd, opts), checkout);
      const ctx = detectSelfEditContext(cwd, opts);
      assert.equal(ctx.mode, 'live-install');
      assert.equal(ctx.sourceRoot, checkout);
    }
    fs.unlinkSync(meta);
  }
  markerCheckout(path.join(home, 'yunuspi'));
  assert.equal(discoverHarnessSourceRoot(installRoot, opts), path.join(home, 'yunuspi'));
  fs.writeFileSync(path.join(installRoot, 'installation.json'), JSON.stringify({ sourcePath: checkout }));
  for (const cwd of [path.join(home, '.local/share/yunuspi/extensions'), path.join(home, '.config/YunusPi')]) {
    const ctx = detectSelfEditContext(cwd, opts);
    assert.equal(ctx.mode, 'runtime-share');
    for (const text of [ctx.mode, checkout, installRoot, 'npm run build:core', 'node scripts/check-public.mjs', 'live running hooks']) assert.ok(ctx.guidance.includes(text), text);
  }
  assert.equal(detectSelfEditContext(path.join(dir, 'other-project'), opts).mode, 'none');
  const share = path.join(home, '.local/share/yunuspi');
  for (const [base, expected] of [[agentRoot, path.join(checkout, 'agent/extensions/foo.ts')], [share, path.join(checkout, 'extensions/foo.ts')]]) {
    assert.ok(selfEditTargetWarning(path.join(base, 'extensions/foo.ts'), installRoot, opts)?.includes(expected));
    for (const data of ['memory', 'sessions', 'task-state', 'checkpoints', 'reminders']) assert.equal(selfEditTargetWarning(path.join(base, data, 'entry'), installRoot, opts), undefined);
  }
  assert.equal(selfEditTargetWarning(path.join(checkout, 'agent/extensions/foo.ts'), installRoot, opts), undefined);
});

test('hooks emit maintenance guidance and nonblocking warnings once per session', async t => {
  const dir = fixture(t), hooks = new Map();
  safety.default({ on: (name, fn) => hooks.set(name, [...(hooks.get(name) ?? []), fn]), appendEntry() {} });
  const ctx = { cwd: dir, hasUI: false, sessionManager: { getSessionId: () => 'test', getBranch: () => [] } };
  const runHooks = async (name, event, context = ctx) => {
    const results = [];
    for (const fn of hooks.get(name) ?? []) results.push(await fn(event, context));
    return results;
  };
  const prevChild = process.env.PI_SUBAGENT_CHILD;
  const shareCtx = { ...ctx, cwd: path.join(fs.realpathSync(os.homedir()), '.local/share/yunuspi') };
  try {
    process.env.PI_SUBAGENT_CHILD = '1';
    assert.ok((await runHooks('before_agent_start', { prompt: 'Fix the project' }, { ...ctx, cwd: root })).every(result => result === undefined));
    delete process.env.PI_SUBAGENT_CHILD;
    const first = await runHooks('before_agent_start', { prompt: 'Fix the project' }, shareCtx);
    assert.equal(first.find(result => result?.message)?.message.customType, 'harness-maintenance-safety');
    assert.match(first.find(result => result?.message).message.content, /mode=runtime-share/);
    assert.ok((await runHooks('before_agent_start', { prompt: 'Continue' }, shareCtx)).every(result => result === undefined));
  } finally {
    if (prevChild === undefined) delete process.env.PI_SUBAGENT_CHILD;
    else process.env.PI_SUBAGENT_CHILD = prevChild;
  }
  const existing = path.join(dir, 'large.ts');
  fs.writeFileSync(existing, 'x'.repeat(512));
  const cases = [
    ['bash', { command: 'npm test || true' }],
    ['bash', { command: 'git commit --no-verify -m "x"' }],
    ['write', { path: existing, content: '' }],
    ['write', { path: path.join(dir, 'config.ts'), content: secretContents[1] }],
    ['edit', { path: path.join(dir, 'token.ts'), oldText: 'a', newText: secretContents[2] }],
  ];
  let id = 0;
  const invoke = async (toolName, input) => {
    const toolCallId = `call-${id++}`;
    const results = await runHooks('tool_call', { toolName, input, toolCallId });
    assert.ok(results.every(result => result === undefined), JSON.stringify(results));
    const outputs = await runHooks('tool_result', { toolName, input, toolCallId, isError: false, content: [{ type: 'text', text: 'done' }] });
    return outputs.flatMap(result => result?.content ?? []).map(item => item.text).join('\n');
  };
  for (const args of cases) {
    assert.match(await invoke(...args), /\[Reckless-Action Warning\]/);
    assert.doesNotMatch(await invoke(...args), /\[Reckless-Action Warning\]/);
  }
  await runHooks('session_start', {});
  for (const args of cases) {
    assert.match(await invoke(...args), /\[Reckless-Action Warning\]/);
    assert.doesNotMatch(await invoke(...args), /\[Reckless-Action Warning\]/);
  }
});
