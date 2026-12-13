import { CHROME_DESCRIPTION, chromeParameters, findYunusChrome, callYunusChrome } from './lib/yunuschrome.ts';

export default function yunuschrome(pi: any) {
  const launcher = findYunusChrome();
  if (!launcher) return;
  pi.registerTool({
    name: 'chrome', label: 'Chrome', description: CHROME_DESCRIPTION, parameters: chromeParameters,
    async execute(_id: string, params: any, signal: AbortSignal | undefined, _update: unknown, ctx: any) {
      // The launcher bounds a session id to 100 characters; a longer manager id is cut, not rejected.
      const session = String(ctx?.sessionManager?.getSessionId?.() || process.pid).slice(0, 100);
      return callYunusChrome(launcher, { ...params, session: `pi-${session}`.slice(0, 100) }, signal, ctx?.model?.input?.includes('image') === true);
    },
  });
}
