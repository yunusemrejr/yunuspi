import { TOOLS } from './lib/utility-mcp/catalog.mjs';
import { UtilityClient } from './lib/utility-client.ts';
import fs from 'node:fs';
import registerSmallTools from './lib/small-tools.ts';
import registerSourceCheck from './lib/source-check.ts';
import { registerContextCodeTools } from './pi-lens/context-tools.ts';

// Identical guidelines let Pi deduplicate this shared advice across the utility tools.
const UTILITY_GUIDANCE = 'Prefer utility probes over shell/Python inspection snippets. Use explicit paths for files; inspect truncation flags and narrow or paginate incomplete results.';

/** Native tool exposure, MCP lifecycle and prompt guidance share one catalog. */
export default function utilityTools(pi: any) {
  // Context slices and the advisory post-edit source check share this owner so subagents that list utility-tools.ts get them too.
  registerSmallTools(pi);
  registerContextCodeTools(pi);
  registerSourceCheck(pi);
  const MAX_CLIENTS = 4;
  const clients = new Map<string, UtilityClient>();
  const ensure = (cwd: string) => {
    const root = fs.realpathSync(cwd);
    const existing = clients.get(root);
    if (existing) {
      clients.delete(root);
      clients.set(root, existing);
      return existing;
    }
    if (clients.size >= MAX_CLIENTS) {
      const oldest = clients.keys().next().value;
      if (oldest !== undefined) {
        const evicted = clients.get(oldest);
        clients.delete(oldest);
        evicted?.close();
      }
    }
    const created = new UtilityClient(root);
    clients.set(root, created);
    return created;
  };
  // The handshake runs beside the session start instead of holding it; a call that arrives
  // meanwhile joins the same start, and a failure is still reported to the person.
  const start = (_event: any, ctx: any) => {
    const failed = () => { ctx.ui?.notify?.('Utility MCP startup failed; the harness will retry automatically on use.', 'warning'); };
    try { void ensure(ctx.cwd).start().catch(failed); }
    catch { failed(); }
  };
  pi.on('session_start', start);
  pi.on('session_shutdown', () => {
    for (const c of clients.values()) c.close();
    clients.clear();
  });
  for (const spec of TOOLS) pi.registerTool({
    name: spec.name,
    label: spec.name.replaceAll('_', ' '),
    description: spec.description,
    parameters: spec.inputSchema,
    promptSnippet: spec.description.split('. ')[0],
    promptGuidelines: [UTILITY_GUIDANCE],
    async execute(_id: string, args: unknown, signal: AbortSignal, _update: unknown, ctx: any) {
      try { return await ensure(ctx.cwd).call(spec.name, args, signal); }
      catch (error) { return { isError: true, content: [{ type: 'text', text: JSON.stringify({ error: error instanceof Error ? error.message : 'Utility unavailable; automatic retry is enabled' }) }] }; }
    },
  });
}
