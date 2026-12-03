// Temporary Windows sweep reporter (ci/** branch only): one JSON line per failed test with enough detail to fix it.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const rel = file => file ? path.relative(process.cwd(), file.startsWith('file:') ? fileURLToPath(file) : file).replaceAll('\\', '/') : '';
export default async function* (source) {
  const stderr = new Map(), seen = new Set();
  for await (const event of source) {
    if (event.type === 'test:stderr') {
      const key = rel(event.data.file);
      stderr.set(key, ((stderr.get(key) ?? '') + event.data.message).slice(-2500));
    }
    if (event.type !== 'test:fail' || event.data.details?.type === 'suite') continue;
    const error = event.data.details?.error, cause = error?.cause ?? error, file = rel(event.data.file);
    const stack = String(cause?.stack ?? '').split('\n').filter(l => /^\s+at /.test(l) && !/node:internal/.test(l)).slice(0, 3).map(l => l.trim().replaceAll(process.cwd(), '.')).join(' | ');
    const message = String(cause?.message ?? cause).replaceAll(process.cwd(), '.').slice(0, 700);
    const generic = /^'?test failed'?$/.test(message);
    const key = `${file} ${message.slice(0, 120)}`;
    const record = { f: file, n: event.data.name.slice(0, 120), ...(seen.has(key) ? { m: '(same as above)' } : { m: message, c: cause?.code, s: stack || undefined, e: generic ? stderr.get(file) : undefined }) };
    seen.add(key);
    yield `${JSON.stringify(record)}\n`;
  }
}
