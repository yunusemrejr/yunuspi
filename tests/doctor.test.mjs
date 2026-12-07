import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { probePrograms, installLine, render, exitCode } from '../agent/scripts/doctor.mjs';

const FAKE_HOME = '/tmp/doctor-home';

const baseRun = {
  git: 'git version 2.47.1',
  bash: 'GNU bash, version 5.2.21(1)-release (x86_64-pc-linux-gnu)',
  bwrap: 'bubblewrap 0.9.0',
  rg: 'ripgrep 14.1.1 (rev 4649aa9700)',
};

function fakeRun(table) {
  return (command, args) => {
    const key = [command, ...args].join(' ');
    const output = Object.hasOwn(table, key) ? table[key] : Object.hasOwn(table, command) ? table[command] : null;
    return output === null ? { ok: false, stdout: '' } : { ok: true, stdout: output };
  };
}

function fakeExists(paths) {
  const found = new Set(paths);
  return (target) => found.has(target);
}

function linuxReport(extra = {}) {
  return probePrograms({
    platform: 'linux',
    env: { HOME: FAKE_HOME, PATH: '/usr/bin', ...(extra.env || {}) },
    manager: extra.manager === undefined ? 'apt' : extra.manager,
    run: extra.run || fakeRun(baseRun),
    exists: extra.exists || fakeExists([]),
    readdir: extra.readdir || (() => []),
    nodeVersion: extra.nodeVersion || 'v24.21.0',
    version: '0.61.2',
    osInfo: { type: 'Linux', release: '6.8.0-test', arch: 'x64' },
    agentDir: extra.agentDir,
  });
}

test('Linux apt report lists ready and missing programs with install lines', () => {
  const report = linuxReport();
  const byId = Object.fromEntries(report.programs.map((program) => [program.id, program]));

  assert.equal(byId.node.status, 'ready');
  assert.equal(byId.node.version, '24.21.0');
  assert.equal(byId.git.version, '2.47.1');
  assert.equal(byId.bash.version, '5.2.21');
  assert.equal(byId.bwrap.status, 'ready');
  assert.equal(byId.rg.status, 'ready');
  assert.equal(byId.python.status, 'missing');
  assert.equal(byId.ffmpeg.install, 'sudo apt install -y ffmpeg');
  assert.equal(byId.tesseract.install, 'sudo apt install -y tesseract-ocr');
  assert.equal(byId.libreoffice.install, 'sudo apt install -y libreoffice');
  assert.equal(byId.xdotool.status, 'missing');
  assert.equal(exitCode(report), 0);

  const text = render(report);
  assert.match(text, /^YunusPi doctor \u00b7 0\.61\.2 \u00b7 Linux 6\.8\.0-test \(x64\)$/m);
  assert.match(text, /^Ready$/m);
  assert.match(text, /^Missing, optional$/m);
  assert.match(text, /^ {2}ffmpeg +video and audio tools +sudo apt install -y ffmpeg$/m);
  assert.match(text, /^ {2}sudo apt install -y python3 ffmpeg blender libreoffice tesseract-ocr imagemagick xdotool libsecret-tools yt-dlp; node scripts\/install\.mjs/m);
  assert.match(text, /^YunusPi doctor[^\n]*\n\nReady\n/m);
  assert.match(text, /\n\nProvider keys: /);
  assert.doesNotMatch(text, /\n\n\n/);
});

test('Linux with no package manager prints package names only', () => {
  const report = linuxReport({ manager: null });
  const ffmpeg = report.programs.find((program) => program.id === 'ffmpeg');

  assert.equal(ffmpeg.install, 'ffmpeg');
  assert.equal(installLine('rg', { platform: 'linux', manager: null }), 'ripgrep');
  assert.match(render(report), /^ {2}python3 ffmpeg blender libreoffice tesseract-ocr imagemagick xdotool libsecret-tools yt-dlp; node scripts\/install\.mjs/m);
});

test('Linux package names follow the detected manager', () => {
  assert.equal(installLine('tesseract', { platform: 'linux', manager: 'dnf' }), 'sudo dnf install -y tesseract');
  assert.equal(installLine('imagemagick', { platform: 'linux', manager: 'dnf' }), 'sudo dnf install -y ImageMagick');
  assert.equal(installLine('libreoffice', { platform: 'linux', manager: 'pacman' }), 'sudo pacman -S --needed libreoffice-fresh');
  assert.equal(installLine('bwrap', { platform: 'linux', manager: 'apt' }), 'sudo apt install -y bubblewrap');

  const detected = probePrograms({
    platform: 'linux',
    env: { HOME: FAKE_HOME, PATH: '/usr/bin' },
    run: fakeRun(baseRun),
    exists: fakeExists(['/usr/bin/pacman']),
    readdir: () => [],
    nodeVersion: 'v24.21.0',
  });
  assert.equal(detected.manager, 'pacman');
  assert.equal(detected.programs.find((program) => program.id === 'ffmpeg').install, 'sudo pacman -S --needed ffmpeg');
});

test('win32 accepts Git Bash by path and prints winget install lines', () => {
  const programFiles = 'C:\\Program Files';
  const gitBash = path.join(programFiles, 'Git', 'bin', 'bash.exe');
  const report = probePrograms({
    platform: 'win32',
    env: { ProgramFiles: programFiles, LOCALAPPDATA: 'C:\\Users\\test\\AppData\\Local', PATH: 'C:\\Windows' },
    run: fakeRun({}),
    exists: fakeExists([gitBash]),
    readdir: () => ['chromium-1248'],
    nodeVersion: 'v24.21.0',
    version: '0.61.2',
  });
  const byId = Object.fromEntries(report.programs.map((program) => [program.id, program]));

  assert.equal(byId.bash.status, 'ready');
  assert.equal(byId.bash.version, 'installed');
  assert.equal(byId.git.status, 'missing');
  assert.equal(byId.git.install, 'winget install --id Git.Git -e');
  assert.equal(byId.python.install, 'winget install --id Python.Python.3.13 -e');
  assert.equal(byId.chromium.status, 'ready');
  assert.equal(byId.chromium.version, 'chromium-1248');
  assert.equal(byId.bwrap, undefined);
  assert.equal(byId.xdotool, undefined);
  assert.equal(exitCode(report), 1);

  const text = render(report);
  assert.match(text, /^Isolation: off on Windows\. Commands run without the Linux sandbox; WSL2 gives the isolated runtime\.$/m);
  assert.match(text, /winget install --id Git\.Git -e/);
  assert.match(text, /winget install --id BurntSushi\.ripgrep\.MSVC -e; winget install --id Python\.Python\.3\.13 -e;/);
  assert.doesNotMatch(text, /\bbwrap\b/);
});

test('isolation line is accurate for each platform', () => {
  assert.match(render(linuxReport()), /^Isolation: commands run inside bubblewrap\.$/m);
  assert.match(
    render(linuxReport({ run: fakeRun({ ...baseRun, bwrap: null }) })),
    /^Isolation: bubblewrap is missing\. Commands will not start until it is installed\.$/m,
  );

  const win32 = probePrograms({
    platform: 'win32',
    env: { ProgramFiles: 'C:\\Program Files', LOCALAPPDATA: 'C:\\Users\\test\\AppData\\Local', PATH: 'C:\\Windows' },
    run: fakeRun(baseRun),
    exists: fakeExists([]),
    readdir: () => [],
    nodeVersion: 'v24.21.0',
  });
  assert.match(render(win32), /^Isolation: off on Windows\. Commands run without the Linux sandbox; WSL2 gives the isolated runtime\.$/m);

  const mac = probePrograms({
    platform: 'darwin',
    env: { HOME: FAKE_HOME },
    run: fakeRun(baseRun),
    exists: fakeExists([]),
    readdir: () => [],
    nodeVersion: 'v24.21.0',
  });
  assert.match(render(mac), /^Isolation: Seatbelt is missing \(\/usr\/bin\/sandbox-exec\)\. Commands will not start\.$/m);
  assert.equal(mac.programs.find((program) => program.id === 'seatbelt').status, 'missing');
  const sealed = probePrograms({
    platform: 'darwin',
    env: { HOME: FAKE_HOME },
    run: fakeRun(baseRun),
    exists: fakeExists(['/usr/bin/sandbox-exec']),
    readdir: () => [],
    nodeVersion: 'v24.21.0',
  });
  assert.match(render(sealed), /^Isolation: commands run inside Seatbelt \(sandbox-exec\)\.$/m);
  assert.equal(installLine('blender', { platform: 'darwin' }), 'brew install --cask blender');
  assert.equal(installLine('rg', { platform: 'darwin' }), 'brew install ripgrep');
  assert.equal(installLine('seatbelt', { platform: 'darwin' }), null);
});

test('a missing required program gives exit code 1', () => {
  const report = linuxReport({ run: fakeRun({ ...baseRun, git: null }) });
  assert.equal(report.programs.find((program) => program.id === 'git').status, 'missing');
  assert.equal(exitCode(report), 1);
});

test('Node older than 22.19.0 is reported as missing and required', () => {
  const report = linuxReport({ nodeVersion: 'v22.18.0' });
  const node = report.programs.find((program) => program.id === 'node');

  assert.equal(node.status, 'missing');
  assert.equal(node.required, true);
  assert.equal(node.version, '22.18.0');
  assert.equal(exitCode(report), 1);
  assert.match(render(report), /Missing, required[\s\S]*node +runs YunusPi/);
});

test('brief line has one shape with missing programs and one when nothing is missing', () => {
  const base = {
    version: '0.61.2',
    platform: 'Linux 6.8.0-test (x64)',
    providerKeys: { env: [], savedLogin: false },
    isolation: 'commands run inside bubblewrap',
    manager: 'apt',
    platformKind: 'linux',
  };
  const programs = [
    { id: 'node', status: 'ready', required: true, version: '24.0.0', purpose: 'runs YunusPi', install: 'x' },
    { id: 'git', status: 'ready', required: true, version: '2.47.1', purpose: 'version control and updates', install: 'x' },
    { id: 'bash', status: 'missing', required: true, version: null, purpose: 'the shell tool', install: 'sudo apt install -y bash' },
    { id: 'ffmpeg', status: 'missing', required: false, version: null, purpose: 'video and audio tools', install: 'sudo apt install -y ffmpeg' },
  ];

  assert.equal(
    render({ ...base, programs }, 'brief'),
    'Ready: 2 programs. Missing: bash (required), ffmpeg. Run `yunuspi doctor` for the install lines.\n',
  );
  assert.equal(
    render({ ...base, programs: programs.filter((program) => program.status === 'ready') }, 'brief'),
    'Ready: 2 programs. Nothing missing.\n',
  );
});

test('JSON output has the documented shape', () => {
  const parsed = JSON.parse(render(linuxReport(), 'json'));

  assert.deepEqual(Object.keys(parsed), ['version', 'platform', 'programs', 'providerKeys', 'isolation']);
  assert.equal(parsed.version, '0.61.2');
  assert.equal(parsed.platform, 'Linux 6.8.0-test (x64)');
  assert.deepEqual(Object.keys(parsed.programs[0]), ['id', 'status', 'required', 'version', 'purpose', 'install']);
  assert.equal(parsed.programs[0].id, 'node');
  assert.deepEqual(parsed.providerKeys, { env: [], savedLogin: false });
  assert.equal(typeof parsed.isolation, 'string');
});

test('provider key values never appear in any output', () => {
  const secret = 'fake-provider-value-1234';
  const report = linuxReport({ env: { OPENAI_API_KEY: secret, ANTHROPIC_API_KEY: '' } });

  assert.deepEqual(report.providerKeys.env, ['OPENAI_API_KEY']);
  for (const mode of ['default', 'brief', 'json']) {
    assert.doesNotMatch(render(report, mode), new RegExp(secret));
  }
  assert.match(render(report), /Provider keys: OPENAI_API_KEY is set\./);
});

test('a saved login is reported by existence only', () => {
  const agentDir = path.join(FAKE_HOME, 'agent');
  const report = linuxReport({ agentDir, exists: fakeExists([path.join(agentDir, 'auth.json')]) });

  assert.equal(report.providerKeys.savedLogin, true);
  assert.match(render(report), /Provider keys: a saved login exists\./);
});
