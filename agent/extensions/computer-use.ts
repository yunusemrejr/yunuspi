import { COMPUTER_USE_DESCRIPTION, computerUseParameters, createComputerUseSession } from './lib/computer-use.ts';

export default function computerUse(pi: any) {
  let session = createComputerUseSession();
  const reset = () => {
    session.close();
    session = createComputerUseSession();
  };
  pi.on('session_start', reset);
  pi.on('session_shutdown', () => session.close());
  pi.registerTool({
    name: 'computer_use',
    label: 'Desktop',
    description: COMPUTER_USE_DESCRIPTION,
    parameters: computerUseParameters,
    async execute(_id: string, params: unknown, signal: AbortSignal | undefined, _update: unknown, ctx: any) {
      return session.execute(params, signal, ctx?.model?.input?.includes('image') === true);
    },
  });
}
