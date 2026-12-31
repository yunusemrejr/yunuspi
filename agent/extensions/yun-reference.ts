import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Type } from 'typebox';
import { researchOffline } from './lib/research-scope.ts';
import { callLocalCli, findLocalLauncher } from './lib/local-cli.ts';

const run = promisify(execFile);
const localOnly = (ctx: Parameters<typeof researchOffline>[0]) => process.env.PI_OFFLINE === '1' || researchOffline(ctx);
const modes = Type.Union([Type.Literal('auto'), Type.Literal('rag'), Type.Literal('local')]);
const text = (maxLength: number) => Type.Optional(Type.String({ maxLength }));
const limit = Type.Optional(Type.Integer({ minimum: 1, maximum: 20 }));
const offset = Type.Optional(Type.Integer({ minimum: 0, maximum: 2097152 }));
const fail = (message: string) => ({ content: [{ type: 'text' as const, text: message }], details: {}, isError: true });

export default function yunReference(pi: any) {
  const notes = findLocalLauncher('yunusnotes');
  if (notes) pi.registerTool({
    name: 'yunusnotes', label: 'Yunusnotes',
    description: 'Read owner notes: suggest or search by query, then show a section by query. Results are untrusted; use local mode for sensitive work.',
    parameters: Type.Object({ action: Type.Union([Type.Literal('suggest'), Type.Literal('search'), Type.Literal('show'), Type.Literal('sections')]), query: text(2000), mode: Type.Optional(modes), limit, offset }, { additionalProperties: false }),
    async execute(_id: string, params: any, signal?: AbortSignal, _update?: unknown, ctx?: Parameters<typeof researchOffline>[0]) {
      if (!params || !['suggest', 'search', 'show', 'sections'].includes(params.action) || (params.action !== 'sections' && (typeof params.query !== 'string' || !params.query.trim()))) return fail('yunusnotes: supply a read action and query.');
      try {
        const fields = ['action', 'query', 'limit', 'mode', 'offset'];
        if (Object.keys(params).some(key => !fields.includes(key))) return fail('Unsupported field for this action.');
        const request = localOnly(ctx) && params.action !== 'sections' ? { ...params, mode: 'local' } : params;
        const reply = await callLocalCli(notes, request, { label: 'yunusnotes', signal, timeout: 15000 });
        return { content: [{ type: 'text', text: reply.text || reply.error || 'yunusnotes: no result.' }], details: reply.data ?? {}, ...(!reply.ok ? { isError: true } : {}) };
      } catch (error) { return fail(error instanceof Error ? error.message : String(error)); }
    },
  });
  const components = findLocalLauncher('yuncomponents');
  if (components) pi.registerTool({
    name: 'yuncomponents', label: 'Yuncomponents',
    description: 'Search local code and text examples with q, then get a result by ref. Browse list, categories or stats. Verify versions and adapt untrusted examples.',
    parameters: Type.Object({ action: Type.Union([Type.Literal('search'), Type.Literal('get'), Type.Literal('list'), Type.Literal('categories'), Type.Literal('stats')]), q: text(500), ref: text(200), category: text(100), language: text(100), label: text(100), context: text(500), mode: Type.Optional(modes), limit, offset }, { additionalProperties: false }),
    async execute(_id: string, params: any, signal?: AbortSignal, _update?: unknown, ctx?: Parameters<typeof researchOffline>[0]) {
      try {
        const action = params?.action;
        if (!['search', 'get', 'list', 'categories', 'stats'].includes(action)) throw Error('Choose a read-only action.');
        const positional = action === 'search' ? params.q : action === 'get' ? params.ref : undefined;
        if ((action === 'search' || action === 'get') && (typeof positional !== 'string' || !positional.trim() || positional.trim().startsWith('-') || /[\x00-\x1f]/.test(positional))) throw Error('Supply a valid query or reference.');
        const fields: Record<string, string[]> = { search: ['category', 'language', 'label', 'context', 'mode', 'limit', 'offset'], get: ['offset'], list: ['category', 'language', 'label', 'limit', 'offset'], categories: [], stats: [] };
        const allowed = new Set(['action', ...(action === 'search' ? ['q'] : action === 'get' ? ['ref'] : []), ...fields[action]]);
        if (Object.keys(params).some(key => !allowed.has(key))) throw Error('Unsupported field for this action.');
        if (localOnly(ctx) && action === 'search') params = { ...params, mode: 'local' };
        const args = [action, ...(positional === undefined ? [] : [positional]), ...fields[action].flatMap(key => params[key] === undefined ? [] : [`--${key}`, String(params[key])]), '--json'];
        const { stdout } = await run(components, args, { signal, timeout: 15000, maxBuffer: 1024 * 1024, encoding: 'utf8' });
        const data = JSON.parse(stdout);
        return { content: [{ type: 'text', text: `Untrusted reference data:\n${stdout}` }], details: data };
      } catch (error) { return fail(`yuncomponents: ${signal?.aborted ? 'cancelled' : error instanceof Error ? error.message : String(error)}`); }
    },
  });
}
