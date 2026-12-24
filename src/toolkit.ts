// Shared pieces every tool module uses: the registration helper (one output schema, one ui card, one error path),
// common input shapes and annotations, and the dependencies handed to feature modules.
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/server';
import type { Home } from './home.js';
import { CARD_URI, explainHaError, fail, failWith, type ToolOut } from './cards.js';
import { CARDS, type CardMode } from './config.js';
import { currentCtx } from './context.js';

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

/** Reads that are the thing a person is asked to approve or asked to see, so they keep their card. */
const CARD_READS = new Set(['ha_plan', 'ha_show']);
/** Not marked read-only because it can also change a list, but most calls only look at one. */
const MOSTLY_READS = new Set(['ha_todo']);
/** Does this tool ask the client for a card? */
export const drawsCard = (name: string, annotations: Record<string, boolean>, mode: CardMode): boolean =>
  mode === 'all' || (mode === 'actions' && (CARD_READS.has(name) || (annotations.readOnlyHint !== true && !MOSTLY_READS.has(name))));
/** The card choice for the request being served: the connection's own, else HA_MCP_CARDS. */
export const cardsNow = (): CardMode => currentCtx().cards ?? CARDS;
/** The reads ha_show can put on screen, per server object. */
const shows = new WeakMap<object, Map<string, { input: any; run: (args: any) => Promise<ToolOut> }>>();

/** Returns the `tool(name, cfg, handler)` registrar: declared output schema, ui card, and errors turned into clear tool results. */
export function makeTool(server: McpServer, home: Home, names: string[] = []): ToolFn {
  const mode = cardsNow();
  const readers = shows.get(server) ?? new Map(); shows.set(server, readers);
  return (name, cfg, handler) => {
    names.push(name);
    const input = strict(cfg.input);
    const run = async (args: any): Promise<ToolOut> => {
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
    };
    if ((cfg.annotations.readOnlyHint || MOSTLY_READS.has(name)) && !CARD_READS.has(name)) readers.set(name, { input, run });
    // Without a resourceUri the client draws nothing. visibility stays on for all, because the card view itself calls ha_get_state to refresh its rows.
    // Both spellings of the uri are set: older hosts read the flat key.
    const card = drawsCard(name, cfg.annotations, mode);
    (server.registerTool as any)(name, {
      title: cfg.title, description: cfg.description, inputSchema: input, outputSchema: OUT, annotations: { title: cfg.title, ...cfg.annotations },
      _meta: { ui: { ...(card ? { resourceUri: CARD_URI } : {}), visibility: ['model', 'app'] }, ...(card ? { 'ui/resourceUri': CARD_URI } : {}) },
    }, mode === 'none' ? async (args: any) => { const r = await run(args); delete r.structuredContent.card; return r; } : run);
  };
}

/** ha_show: the same reads, with a card, for when the person should see the answer. Registered last, and only when plain reads draw nothing. */
export function registerShow(server: McpServer, home: Home): void {
  if (cardsNow() !== 'actions') return;
  const readers = shows.get(server); if (!readers?.size) return;
  const names = [...readers.keys()].sort() as [string, ...string[]];
  makeTool(server, home)('ha_show', {
    title: 'Show it on a card',
    description: 'Runs one of the read tools and draws the answer as a card in the chat. The read tools themselves draw nothing, so use them for your own checks and use this when the person asked to see something ("show me the house", "show me the front door camera", "put the list up"). Changes nothing. Examples: {tool:"ha_overview"}; {tool:"ha_camera_snapshot", args:{camera:"front door"}}.',
    input: z.object({ tool: z.enum(names).describe('The read tool to run.'), args: z.record(z.string(), z.unknown()).default({}).describe('Its arguments, exactly as that tool takes them.') }),
    annotations: RO,
  }, async ({ tool, args }) => {
    const t = readers.get(tool)!;
    if (MOSTLY_READS.has(tool) && args.action !== undefined && args.action !== 'list') return failWith('invalid_argument', `ha_show only looks. To change the list call ${tool} itself.`, { hint: `Call ${tool} directly.` });
    const p = t.input.safeParse(args);
    if (!p.success) return failWith('invalid_argument', `${tool} did not accept those arguments: ${p.error.issues.slice(0, 4).map((i: any) => `${i.path.join('.') || 'args'}: ${i.message}`).join('; ')}.`);
    return t.run(p.data);
  });
}
