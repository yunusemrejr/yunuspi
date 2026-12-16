import { createHash } from 'node:crypto';
import { CHROME_DESCRIPTION, chromeParameters, findYunusChrome, callYunusChrome } from './lib/yunuschrome.ts';

export default function yunuschrome(pi: any) {
  const launcher = findYunusChrome();
  if (!launcher) return;
  const recent = new Map<string, number>();
  pi.registerTool({
    name: 'chrome', label: 'Chrome', description: CHROME_DESCRIPTION, parameters: chromeParameters,
    async execute(_id: string, params: any, signal: AbortSignal | undefined, _update: unknown, ctx: any) {
      // The launcher bounds a session id to 100 characters; a longer manager id is cut, not rejected.
      const session = String(ctx?.sessionManager?.getSessionId?.() || process.pid).slice(0, 100);
      if (signal?.aborted) return { isError: true, details: {}, content: [{ type: 'text', text: 'chrome: aborted.' }] };
      const owner = `pi-${session}`.slice(0, 100);
      const steps = Array.isArray(params.steps) ? params.steps : [params];
      const now = Date.now();
      const pending = new Set<string>();
      for (const step of steps) {
        if (step?.action !== 'open' || typeof step.url !== 'string') continue;
        let url = step.url.trim();
        if (/^[^\s:/?#]+:\d+([/?#]|$)/.test(url)) url = 'http://' + url;
        else if (!/^[a-z][a-z0-9+.-]*:/i.test(url) && /^(?:[^\s/?#]+\.[^\s/?#]+|localhost(?:[/?#]|$))/i.test(url)) url = 'https://' + url;
        let destination: URL;
        try { destination = new URL(url); } catch { continue; }
        if (!['http:', 'https:'].includes(destination.protocol)) continue;
        const key = createHash('sha256').update(JSON.stringify([owner, destination.href])).digest('hex');
        if (pending.has(key) || now - (recent.get(key) ?? 0) < 90000) {
          recent.delete(key);
          return { isError: true, details: {}, content: [{ type: 'text', text: 'Repeated open. Inspect tabs and snapshot your task tab. Use go to navigate it. Split deliberate comparisons into separate calls or retry if the tab is gone.' }] };
        }
        pending.add(key);
      }
      for (const key of pending) recent.set(key, now);
      while (recent.size > 64) recent.delete(recent.keys().next().value!);
      // An approval timeout must not spawn a visible tab outside our control.
      const safe = steps.map((step: any) => step?.action === 'open' ? { ...step, terminal_fallback: false } : step);
      const request = Array.isArray(params.steps) ? { ...params, steps: safe } : safe[0];
      return callYunusChrome(launcher, { ...request, session: owner }, signal, ctx?.model?.input?.includes('image') === true);
    },
  });
}
