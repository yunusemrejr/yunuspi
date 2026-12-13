import { SKILLS_DESCRIPTION, callYunusSkills, findYunusSkills, skillsParameters } from './lib/yunskills.ts';

/**
 * The `skills` tool is conditional: without an executable launcher nothing is registered,
 * so a machine that never installed yunskills sees no half-working tool. A `YUNSKILLS_BIN`
 * the owner set is authoritative — when it does not resolve the tool stays off rather than
 * silently running another launcher from PATH.
 */
export default function yunskills(pi: any) {
  const launcher = findYunusSkills();
  if (!launcher) return;
  pi.registerTool({
    name: 'skills', label: 'Skills', description: SKILLS_DESCRIPTION, parameters: skillsParameters,
    async execute(_id: string, params: any, signal: AbortSignal | undefined, _update: unknown) {
      return callYunusSkills(launcher, params, signal);
    },
  });
}
