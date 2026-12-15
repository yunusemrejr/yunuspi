// Hash the complete Rust tree and the external files it embeds. The host,
// desktop and interactive JS can change without recompiling the native CLI.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repo = fileURLToPath(new URL('../', import.meta.url));

export function embeddedInputs(files, read) {
  const embedded = new Set();
  for (const file of files) {
    // If inputs become dynamic, conservatively invalidate on any source change.
    if (file.endsWith('/build.rs')) return null;
    if (!file.endsWith('.rs')) continue;
    const source = read(file);
    for (const match of source.matchAll(/\binclude(?:_str|_bytes)?\b/g)) {
      const literal = /^\s*!\s*\(\s*"([^"\\]+)"\s*,?\s*\)/.exec(source.slice(match.index + match[0].length));
      if (!literal) return null;
      const input = path.posix.normalize(path.posix.join(path.posix.dirname(file), literal[1]));
      if (!input.startsWith('core-rs/')) embedded.add(input);
    }
  }
  return [...embedded].sort();
}

export function nativeDigest(root = repo, compiler = execFileSync('rustc', ['-vV'], { cwd: path.join(root, 'core-rs') })) {
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: 'pipe' });
  const files = git('ls-tree', '-rz', '--name-only', 'HEAD', 'core-rs').split('\0').filter(Boolean);
  const embedded = embeddedInputs(files, file => readFileSync(path.join(root, file), 'utf8'));
  const inputs = embedded ? ['core-rs', ...embedded, 'scripts/install.mjs', 'scripts/ci-native-inputs.mjs', '.github/actions/installer-cache'] : [''];
  const hash = createHash('sha256');
  try {
    hash.update(JSON.stringify(inputs));
    hash.update(git('rev-parse', ...inputs.map(input => 'HEAD:' + input)));
  } catch {
    // Commented and cfg-disabled includes can name files absent from this checkout.
    hash.update(git('rev-parse', '--verify', 'HEAD^{tree}'));
  }
  hash.update(compiler);
  return hash.digest('hex');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) console.log(nativeDigest());
