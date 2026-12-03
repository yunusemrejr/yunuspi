// Temporary: compact failure list in annotations (GitHub keeps 4096 characters of each, ten per level and step).
import fs from 'node:fs';
const [file, label, part = '1'] = process.argv.slice(2);
const records = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(JSON.parse) : [];
const groups = new Map();
for (const r of records) {
  const message = r.m === '(same as above)' ? undefined : r.m;
  if (message === undefined) continue;
  const clean = (r.e ? `${r.e.split('\n').filter(l => /Error|error|assert/i.test(l)).slice(0, 3).join(' ')} ` : '') + message;
  const at = (r.s ?? '').split(' | ')[0].replace(/file:\/\/\/\S*?yunuspi\/yunuspi\//, '').replace(/^at /, '');
  const row = `- ${r.n.slice(0, 60)} :: ${clean.replace(/\s+/g, ' ').slice(0, 260)}${at ? ` @${at.slice(-80)}` : ''}`;
  groups.set(r.f, [...(groups.get(r.f) ?? []), row]);
}
const counts = new Map();
for (const r of records) counts.set(r.f, (counts.get(r.f) ?? 0) + 1);
const chunks = [''];
for (const [f, rows] of [...groups].sort()) {
  for (const line of [`## ${f.replace('tests/', '')} (${counts.get(f)})`, ...rows.slice(0, 6)]) {
    if (chunks.at(-1).length + line.length > 3900) chunks.push('');
    chunks[chunks.length - 1] += `${line}\n`;
  }
}
const escape = v => v.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
const start = (Number(part) - 1) * 20;
if (part === '1') console.log(`::notice title=${label} count::${records.length} failed tests in ${counts.size} files, ${chunks.length} chunks`);
chunks.slice(start, start + 20).forEach((chunk, i) => chunk && console.log(`::${i < 10 ? 'error' : 'warning'} title=${label} part ${start + i + 1}::${escape(chunk)}`));
