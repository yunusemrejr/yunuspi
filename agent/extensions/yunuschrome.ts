import { CHROME_DESCRIPTION, chromeParameters, findYunusChrome, callYunusChrome } from './lib/yunuschrome.ts';

export default function yunuschrome(pi: any) {
  const launcher = findYunusChrome();
  if (!launcher) return;
  pi.registerTool({
    name: 'chrome', label: 'Chrome', description: CHROME_DESCRIPTION, parameters: chromeParameters,
    async execute(_id: string, params: any, signal: AbortSignal | undefined, _update: unknown, ctx: any) {
      const session = ctx?.sessionManager?.getSessionId?.() || process.pid;
      return callYunusChrome(launcher, { ...params, session: `pi-${session}` }, signal, ctx?.model?.input?.includes('image') === true);
    },
  });
}
