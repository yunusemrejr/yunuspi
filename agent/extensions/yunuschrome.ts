import { CHROME_DESCRIPTION, chromeParameters, findYunusChrome, callYunusChrome } from './lib/yunuschrome.ts';

export default function yunuschrome(pi: any) {
  const launcher = findYunusChrome();
  if (!launcher) return;
  pi.registerTool({
    name: 'chrome', label: 'Chrome', description: CHROME_DESCRIPTION, parameters: chromeParameters,
    async execute(_id: string, params: any, signal: AbortSignal | undefined, _update: unknown, ctx: any) {
      // The launcher bounds a session id to 100 characters; a longer manager id is cut, not rejected.
      const session = String(ctx?.sessionManager?.getSessionId?.() || process.pid).slice(0, 100);
      if (signal?.aborted) return { isError: true, details: {}, content: [{ type: 'text', text: 'chrome: aborted.' }] };
      const owner = `pi-${session}`.slice(0, 100);
      const steps = Array.isArray(params.steps) ? params.steps : [params];
      // yunuschrome itself returns to a tab already on the page and refreshes it.
      // An approval timeout must not spawn a visible tab outside our control.
      const safe = steps.map((step: any) => step?.action === 'open' ? { ...step, terminal_fallback: false } : step);
      const request = Array.isArray(params.steps) ? { ...params, steps: safe } : safe[0];
      return callYunusChrome(launcher, { ...request, session: owner }, signal, ctx?.model?.input?.includes('image') === true);
    },
  });
}
