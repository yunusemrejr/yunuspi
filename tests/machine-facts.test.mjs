import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = path.resolve(import.meta.dirname, '..');
const { parseOsRelease, parseNvidiaSmi, onPath, toolInstalled, machineLine, probeMachine } = await import(pathToFileURL(path.join(root, 'agent/extensions/lib/machine-facts.ts')));
const { sessionFactsText } = await import(pathToFileURL(path.join(root, 'agent/extensions/session-facts.ts')));

const probe = (extra = {}) => ({ os: 'Ubuntu 26.04 LTS', cpus: 8, memTotalGb: 16, memFreeGb: 9, cudaGpu: false, diskFreeGb: 40, display: 'wayland', tools: { present: ['git', 'uv'], missing: ['kaggle'] }, ...extra });

test('os-release and nvidia-smi output are read, not guessed', () => {
  assert.equal(parseOsRelease('NAME="Ubuntu"\nPRETTY_NAME="Ubuntu 26.04.1 LTS"\nID=ubuntu\n'), 'Ubuntu 26.04.1 LTS');
  assert.equal(parseOsRelease('PRETTY_NAME=Fedora Linux 43\n'), 'Fedora Linux 43');
  assert.equal(parseOsRelease('ID=alpine\n'), undefined);
  assert.equal(parseNvidiaSmi('NVIDIA GeForce RTX 4090, 24564\n'), 'NVIDIA GeForce RTX 4090 24 GB');
  assert.equal(parseNvidiaSmi('NVIDIA GeForce RTX 4090, 24564\nNVIDIA GeForce RTX 4090, 24564\n'), '2× NVIDIA GeForce RTX 4090 24 GB', 'every device is listed, alike ones counted');
  assert.equal(parseNvidiaSmi('NVIDIA A100-SXM4-40GB, 40960\nNVIDIA GeForce RTX 3060, 12288\r\nNVIDIA A100-SXM4-40GB, 40960\n'), '2× NVIDIA A100-SXM4-40GB 40 GB, NVIDIA GeForce RTX 3060 12 GB');
  assert.equal(parseNvidiaSmi('NVIDIA T4\n'), 'NVIDIA T4', 'a row without memory keeps its name');
  assert.equal(parseNvidiaSmi('\n'), undefined);
});

test('a tool counts as present only when an executable file of that name is on PATH, with Windows extensions', () => {
  const files = new Set([path.join('/usr/bin', 'git'), path.join('C:\\Tools', 'uv.EXE'.toLowerCase())]);
  assert.equal(onPath('git', '/usr/local/bin:/usr/bin', 'linux', file => files.has(file)), true);
  assert.equal(onPath('kaggle', '/usr/local/bin:/usr/bin', 'linux', file => files.has(file)), false);
  assert.equal(onPath('uv', 'C:\\Tools;C:\\Windows', 'win32', file => files.has(file)), true);
});

test('python and LibreOffice count under the names each platform gives them', () => {
  const files = (...names) => file => names.includes(file.replaceAll('\\', '/'));
  assert.equal(toolInstalled('python3', 'linux', '/usr/bin', files('/usr/bin/python')), false, 'linux names python3');
  assert.equal(toolInstalled('python3', 'win32', 'C:/Py', files('C:/Py/py.exe')), true, 'windows has python or py');
  assert.equal(toolInstalled('libreoffice', 'linux', '/usr/bin', files('/usr/bin/soffice')), true, 'soffice is LibreOffice');
  assert.equal(toolInstalled('libreoffice', 'darwin', '/usr/bin', files('/Applications/LibreOffice.app/Contents/MacOS/soffice')), true, 'the macOS app bundle is not on PATH');
  assert.equal(toolInstalled('libreoffice', 'darwin', '/usr/bin', files()), false);
  assert.equal(toolInstalled('ffmpeg', 'darwin', '/usr/bin', files('/usr/bin/ffmpeg')), true);
});

test('the machine line says whether heavy work can run here', () => {
  assert.equal(machineLine(probe({ gpu: 'AMD graphics' })),
    'Machine: Ubuntu 26.04 LTS, 8 CPUs, 9 of 16 GB RAM free, no CUDA GPU (AMD graphics), 40 GB free disk here, Wayland desktop; has git uv; not on PATH: kaggle.');
  const cuda = machineLine(probe({ gpu: 'NVIDIA L4 24 GB', cudaGpu: true, display: 'headless', diskFreeGb: undefined, tools: { present: [], missing: [] } }));
  assert.equal(cuda, 'Machine: Ubuntu 26.04 LTS, 8 CPUs, 9 of 16 GB RAM free, GPU NVIDIA L4 24 GB, no display.');
});

test('probing this machine is fast and yields a complete line', () => {
  const started = Date.now();
  const line = machineLine(probeMachine(process.cwd()));
  assert.ok(Date.now() - started < 3000);
  assert.match(line, /^Machine: .+, \d+ CPUs, \d+ of \d+ GB RAM free, /);
});

test('the facts line carries the machine line after the Where line', () => {
  const text = sessionFactsText({ now: new Date('2026-12-10T00:00:00Z'), zone: 'UTC', where: 'Where: a folder.', machine: 'Machine: test box.' });
  assert.match(text, /Where: a folder\.\nMachine: test box\./);
  assert.doesNotMatch(sessionFactsText({ now: new Date('2026-12-10T00:00:00Z'), zone: 'UTC' }), /Machine:/);
});
