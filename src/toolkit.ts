// Shared pieces every tool module uses: the registration helper (one output schema, one ui card, one error path),
// common input shapes and annotations, and the dependencies handed to feature modules.
import { z } from 'zod';
import { registerAppTool } from '@modelcontextprotocol/ext-apps/server';
import type { McpServer } from '@modelcontextprotocol/server';
import type { Home } from './home.js';
import { CARD_URI, explainHaError, fail, type ToolOut } from './cards.js';

export const OUT = z.looseObject({ ok: z.boolean(), summary: z.string() });
export const entityRef = z.union([z.string().min(1).max(200), z.array(z.string().min(1).max(200)).min(1).max(60)])
  .describe('Entity id ("light.kitchen_island") or a name as people say it ("kitchen island", "living room lights"). One or several.');
export const confirmShape = {
  confirm: z.boolean().optional().describe('Only for actions that came back with status "needs_confirmation": set true after the person clearly approved.'),
  confirm_token: z.string().max(80).optional().describe('The confirm_token from that preview (valid 5 minutes, bound to the exact action).'),
  dry_run: z.boolean().optional().describe('true = preview what would happen, change nothing.'),
};
export type Handler<A> = (args: A) => Promise<ToolOut> | ToolOut;
export const RO = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
// not idempotent: these tools include toggle, press, next and step actions, so a client must not blindly retry them
export const WR = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
export const DANGER = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false };
export interface ToolCfg<S> { title: string; description: string; input: S; annotations: Record<string, boolean> }
export type ToolFn = <S extends z.ZodObject<any>>(name: string, cfg: ToolCfg<S>, handler: Handler<z.infer<S>>) => void;

/** What feature modules get besides the server and the home. Empty in this build: the place to hand an optional add-on to the intelligence layer. */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export interface Deps {}

/** Tools that still answer while Home Assistant is unreachable. */
const OFFLINE_OK = new Set(['ha_health', 'ha_recent_writes']);

/** Unknown argument names are an error, not silently dropped: a wrong key ("area" where the tool says "room") must not quietly widen the scope. */
const strict = (s: any) => (typeof s?.strict === 'function' ? s.strict() : s);

/** Returns the `tool(name, cfg, handler)` registrar: declared output schema, ui card, and errors turned into clear tool results. */
export function makeTool(server: McpServer, home: Home, names: string[] = []): ToolFn {
  return (name, cfg, handler) => {
    names.push(name);
    (registerAppTool as any)(server, name, {
      title: cfg.title, description: cfg.description, inputSchema: strict(cfg.input), outputSchema: OUT, annotations: { title: cfg.title, ...cfg.annotations },
      _meta: { ui: { resourceUri: CARD_URI } },
    }, async (args: any) => {
      try {
        if (!home.ha.connected && !OFFLINE_OK.has(name)) return fail('Home Assistant is not reachable from this server right now (websocket down). The server keeps retrying; try again in a moment or call ha_health.', { error_code: 'ha_unreachable', hint: 'Try again in a moment, or call ha_health.' });
        return await handler(args);
      } catch (e) {
        // a thrown error is either Home Assistant saying no or a bug here; either way the model gets one plain sentence and a code, never a stack
        const raw = String((e as Error)?.message ?? e).split('\n')[0]!.slice(0, 400);
        const x = explainHaError(raw);
        const code = (e as any)?.error_code ?? (/^cannot read time|^Pass either|^Invalid/i.test(raw) ? 'invalid_argument' : x.code === 'ha_refused' && !(e as any)?.code ? 'internal_error' : x.code);
        const help = code === 'internal_error' ? 'The server hit an unexpected error. If this was a change, ha_recent_writes shows whether anything was written; otherwise try once more.' : code === 'invalid_argument' ? 'Fix the argument and call again.' : x.help;
        return fail(`${name} failed: ${raw}. ${help}`, { error_code: code, hint: help });
      }
    });
  };
}
