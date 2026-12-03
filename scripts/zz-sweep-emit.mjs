// Temporary: pack the failure lines into at most ten large annotations (readable through the public API).
import fs from 'node:fs';
const [file, label] = process.argv.slice(2);
const lines = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean) : [];
const chunks = [''];
for (const line of lines) {
  if (chunks.at(-1).length + line.length > 40_000) chunks.push('');
  chunks[chunks.length - 1] += `${line}\n`;
}
const escape = v => v.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
console.log(`::notice title=${label} count::${lines.length} failed tests, ${chunks.length} chunks`);
chunks.slice(0, 9).forEach((chunk, i) => chunk && console.log(`::error title=${label} part ${i + 1}::${escape(chunk)}`));
