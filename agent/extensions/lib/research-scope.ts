import { localUserInstructions } from './command-intent.ts';

// Match direct instructions only. Descriptions of an offline product, quoted
// material and requests for an explanation do not change this session's scope.
const offline = /^(?:work offline|stay offline|offline only|no (?:internet|network)(?: access)?|(?:do not|don't|never) use the (?:internet|network))$/i;
const noResearch = /^(?:no web(?: access| research| searches)?|(?:do not|don't|never) (?:browse(?: the web)?|search the web|use the web))$/i;
const release = /^(?:go online|allow (?:internet access|network access))$/i;

export function researchOffline(ctx: { sessionManager?: { getBranch?: () => unknown } } | undefined, scope: 'research' | 'network' = 'research'): boolean {
  let entries;
  try { entries = ctx?.sessionManager?.getBranch?.(); } catch { return true; }
  const messages = localUserInstructions(entries);
  for (let i = messages.length - 1; i >= 0; i--) {
    const commands = messages[i].replace(/(```|~~~)[\s\S]*?(?:\1|$)/g, '').replace(/^\s*>.*$/gm, '').split(/[.!;\n]/);
    for (const command of commands.reverse()) {
      const text = command.trim().replace(/^(?:please |now )+/i, '').replace(/’/g, "'");
      if (offline.test(text)) return true;
      if (scope === 'research' && noResearch.test(text)) return true;
      if (scope === 'research' && /^allow web (?:access|research)$/i.test(text)) return false;
      if (release.test(text)) return false;
    }
  }
  return false;
}
