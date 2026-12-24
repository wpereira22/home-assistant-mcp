// End to end over HTTP with the official client: both protocol eras, the secret path, tools, resources, prompts,
// the confirm flow through real tool calls, automations, and live resource subscriptions.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { setup, sleep } from './helpers.js';
import { createFactory } from '../src/server.js';
import { createHttp } from '../src/http.js';
import { URI } from '../src/resources.js';

const SECRET = 'testsecret_abcdefghijklmnopqrstuvwxyz_0123456789';
let t: Awaited<ReturnType<typeof setup>>; let base = ''; let http: ReturnType<typeof createHttp>; let handler: ReturnType<typeof createMcpHandler>;
let legacy: Client, modern: Client;

async function connect(mode: 'legacy' | 'auto') {
  const c = new Client({ name: 'vitest', version: '1.0.0' }, { versionNegotiation: { mode } } as any);
  await c.connect(new StreamableHTTPClientTransport(new URL(`${base}/ha/${SECRET}/mcp`)));
  return c;
}
const text = (r: any) => r.content.find((c: any) => c.type === 'text').text as string;

beforeAll(async () => {
  t = await setup();
  const connector = join(t.dir, 'connector.json');
  writeFileSync(connector, JSON.stringify({ secret: SECRET, publicBase: 'https://example.test' }));
  handler = createMcpHandler(createFactory(t.home, '<!doctype html><p>card</p>'), { legacy: 'stateless' });
  t.ha.onState((id) => handler.notify.resourceUpdated(URI.entity(id)));
  http = createHttp({ handler, health: () => ({ ha_connected: t.ha.connected }), connectorFile: connector, port: 0 });
  base = `http://127.0.0.1:${await http.listen()}`;
  legacy = await connect('legacy'); modern = await connect('auto');
});
afterAll(async () => { await legacy?.close().catch(() => {}); await modern?.close().catch(() => {}); await handler.close(); http.server.closeAllConnections(); http.server.close(); await t.teardown(); });

describe('front door', () => {
  it('answers a plain 404 off the secret path and never hints', async () => {
    for (const p of ['/', '/ha/wrong/mcp', `/ha/${SECRET}/mcp/extra`, '/mcp', `/ha/${SECRET.slice(0, -1)}x/mcp`]) {
      const r = await fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.9' }, body: '{}' });
      expect(r.status).toBe(404); expect(await r.text()).toBe('not found'); expect(r.headers.get('www-authenticate')).toBeNull();
    }
  });
  it('blocks a client after repeated bad paths, even on the right path', async () => {
    const h = { 'content-type': 'application/json', 'x-forwarded-for': '198.51.100.7' };
    for (let i = 0; i < 12; i++) await fetch(`${base}/ha/guess${i}/mcp`, { method: 'POST', headers: h, body: '{}' });
    const r = await fetch(`${base}/ha/${SECRET}/mcp`, { method: 'POST', headers: { ...h, accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
    expect(r.status).toBe(404);
  });
  it('rejects an unknown Host header', async () => {
    const { request } = await import('node:http');
    const status = await new Promise<number>((resolve) => { const u = new URL(base); const req = request({ host: u.hostname, port: u.port, path: `/ha/${SECRET}/mcp`, method: 'POST', headers: { host: 'evil.example', 'content-type': 'application/json' } }, (res) => { res.resume(); resolve(res.statusCode!); }); req.end('{}'); });
    expect(status).toBe(403);
  });
  it('serves health on loopback only', async () => {
    expect((await (await fetch(`${base}/healthz`)).json()).ha_connected).toBe(true);
    expect((await fetch(`${base}/healthz`, { headers: { 'x-forwarded-for': '203.0.113.50' } })).status).toBe(404);
  });
  it('speaks the 2025 handshake to a plain JSON-RPC client', async () => {
    const r = await fetch(`${base}/ha/${SECRET}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'raw', version: '0' } } }) });
    expect(r.status).toBe(200);
    const body = await r.text(); const j = JSON.parse(body.includes('data:') ? body.split('data:')[1]!.trim() : body);
    expect(j.result.serverInfo.name).toBe('home-assistant-mcp'); expect(j.result.protocolVersion).toBe('2025-06-18'); expect(j.result.instructions).toMatch(/needs_confirmation/);
    expect(r.headers.get('mcp-session-id')).toBeNull();
  });
});

describe.each([['legacy (2025)', () => legacy], ['modern (2026-07-28)', () => modern]])('%s client', (_name, get) => {
  it('negotiates and lists tools with schemas and a ui card', async () => {
    const c = get();
    const tools = (await c.listTools()).tools;
    expect(tools.length).toBeGreaterThanOrEqual(24);
    const ctl = tools.find((x) => x.name === 'ha_control')!;
    expect(ctl.inputSchema.properties).toHaveProperty('confirm_token'); expect(ctl.outputSchema).toBeTruthy();
    expect((ctl._meta as any).ui.resourceUri).toBe('ui://ha/card.html');
    expect(tools.find((x) => x.name === 'ha_overview')!.annotations!.readOnlyHint).toBe(true);
    expect(tools.find((x) => x.name === 'ha_automation_delete')!.annotations!.destructiveHint).toBe(true);
  });
  it('ha_overview returns short text, structuredContent and a card', async () => {
    const r: any = await get().callTool({ name: 'ha_overview', arguments: {} });
    expect(text(r)).toMatch(/Kitchen: \d\/3 lights on/); expect(r.structuredContent.ok).toBe(true);
    expect(r.structuredContent.card).toMatchObject({ kind: 'overview', title: 'Test Home' }); expect(r.structuredContent.areas.length).toBe(4);
  });
  it('ha_search finds by fuzzy name', async () => {
    const r: any = await get().callTool({ name: 'ha_search', arguments: { query: 'bedsid lamp' } });
    expect(r.structuredContent.entities[0].entity_id).toBe('light.bedside');
  });
  it('reads resources and templates', async () => {
    const c = get();
    expect((await c.listResources()).resources.map((r) => r.uri)).toEqual(expect.arrayContaining(['ha://overview', 'ha://areas', 'ui://ha/card.html', 'ha://area/kitchen']));
    const e = JSON.parse(((await c.readResource({ uri: 'ha://entity/light.kitchen_island' })).contents[0] as any).text);
    expect(e).toMatchObject({ entity_id: 'light.kitchen_island', area: 'Kitchen' });
    const card = (await c.readResource({ uri: 'ui://ha/card.html' })).contents[0] as any;
    expect(card.mimeType).toBe('text/html;profile=mcp-app');
  });
  it('offers routine prompts', async () => {
    const c = get();
    expect((await c.listPrompts()).prompts.map((p) => p.name)).toEqual(expect.arrayContaining(['good_morning', 'bedtime', 'leaving', 'movie_time', 'create_automation']));
    const p: any = await c.getPrompt({ name: 'movie_time', arguments: { room: 'den' } });
    expect(p.messages[0].content.text).toMatch(/den/);
  });
});

describe('tools through MCP', () => {
  it('controls by name, then undoes exactly', async () => {
    const on: any = await modern.callTool({ name: 'ha_control', arguments: { entity: 'coffee maker', action: 'turn_on' } });
    expect(on.structuredContent.status).toBe('done'); expect(t.ha.states.get('switch.coffee_maker')!.state).toBe('on');
    const id = on.structuredContent.actions[0].write_id;
    const undo: any = await modern.callTool({ name: 'ha_undo', arguments: { write_id: id } });
    expect(undo.structuredContent.status).toBe('done'); expect(t.ha.states.get('switch.coffee_maker')!.state).toBe('off');
    const again: any = await modern.callTool({ name: 'ha_undo', arguments: { write_id: id } });
    expect(again.structuredContent.status).toBe('unchanged');
  });
  it('sets light parameters for an area', async () => {
    const r: any = await modern.callTool({ name: 'ha_control', arguments: { area: 'living room', domain: 'light', action: 'turn_on', brightness_pct: 20, color_temp_kelvin: 2700 } });
    expect(r.structuredContent.status).toBe('done');
    expect(t.mock.calls.at(-1)).toMatchObject({ service: 'turn_on', data: { brightness_pct: 20, color_temp_kelvin: 2700 } });
    expect(t.mock.calls.at(-1)!.target.entity_id.sort()).toEqual(['light.reading_lamp_1', 'light.reading_lamp_2']);
  });
  it('asks instead of guessing an ambiguous name', async () => {
    const r: any = await modern.callTool({ name: 'ha_control', arguments: { entity: 'reading lamp', action: 'turn_off' } });
    expect(r.isError).toBe(true); expect(text(r)).toMatch(/light\.reading_lamp_1.*light\.reading_lamp_2/s);
  });
  it('gates the garage door behind preview + confirm', async () => {
    const p: any = await modern.callTool({ name: 'ha_cover', arguments: { entity: 'garage door', action: 'open' } });
    expect(p.structuredContent.status).toBe('needs_confirmation'); expect(p.structuredContent.card.kind).toBe('confirm'); expect(t.ha.states.get('cover.garage_door')!.state).toBe('closed');
    const blind: any = await modern.callTool({ name: 'ha_cover', arguments: { entity: 'garage door', action: 'open', confirm: true } });
    expect(blind.isError).toBe(true); expect(t.ha.states.get('cover.garage_door')!.state).toBe('closed');
    const ok: any = await modern.callTool({ name: 'ha_cover', arguments: { entity: 'garage door', action: 'open', confirm: true, confirm_token: p.structuredContent.confirm_token } });
    expect(ok.structuredContent.status).toBe('done'); expect(t.ha.states.get('cover.garage_door')!.state).toBe('open');
  });
  it('gates security through ha_security and ha_call_service alike', async () => {
    const a: any = await modern.callTool({ name: 'ha_security', arguments: { entity: 'home alarm', action: 'disarm' } });
    expect(a.structuredContent.status).toBe('needs_confirmation');
    const b: any = await modern.callTool({ name: 'ha_call_service', arguments: { domain: 'switch', service: 'turn_off', entity: 'switch.porch_camera_enabled' } });
    expect(b.structuredContent.status).toBe('needs_confirmation'); expect(t.ha.states.get('switch.porch_camera_enabled')!.state).toBe('on');
    const c: any = await modern.callTool({ name: 'ha_call_service', arguments: { domain: 'shell_command', service: 'reboot' } });
    expect(c.isError).toBe(true); expect(text(c)).toMatch(/Blocked/);
    const d: any = await modern.callTool({ name: 'ha_call_service', arguments: { domain: 'light', service: 'turn_off', data: { entity_id: 'lock.front_door' } } });
    expect(d.isError).toBe(true); expect(text(d)).toMatch(/Put targets/);
  });
  it('returns service responses', async () => {
    const r: any = await modern.callTool({ name: 'ha_call_service', arguments: { domain: 'todo', service: 'get_items', return_response: true } });
    expect(text(r)).toMatch(/Milk/);
  });
  it('runs scenes and scripts by name, media without touching volume', async () => {
    const s: any = await modern.callTool({ name: 'ha_run', arguments: { name: 'living room relax' } });
    expect(s.structuredContent.status).toBe('done'); expect(t.mock.calls.at(-1)).toMatchObject({ domain: 'scene', service: 'turn_on' });
    const m: any = await modern.callTool({ name: 'ha_media', arguments: { entity: 'Living Room', action: 'pause' } });
    expect(m.structuredContent.status).toBe('done'); expect(t.mock.calls.at(-1)).toMatchObject({ service: 'media_pause', data: {} });
    expect(t.ha.states.get('media_player.living_room_speaker')!.attributes.volume_level).toBe(0.3);
    const bad: any = await modern.callTool({ name: 'ha_media', arguments: { entity: 'Living Room', action: 'select_source', source: 'HDMI 9' } });
    expect(bad.isError).toBe(true);
  });
  it('returns a camera still as an image and logs the access', async () => {
    const r: any = await modern.callTool({ name: 'ha_camera_snapshot', arguments: { camera: 'porch' } });
    expect(r.content.find((c: any) => c.type === 'image').mimeType).toBe('image/jpeg');
    const w: any = await modern.callTool({ name: 'ha_recent_writes', arguments: { limit: 3 } });
    expect(text(w)).toMatch(/camera\.snapshot/);
  });
  it('rejects bad input before anything runs', async () => {
    const r: any = await modern.callTool({ name: 'ha_control', arguments: { entity: 'bedside lamp', action: 'explode' } }).catch((e) => ({ isError: true, content: [{ type: 'text', text: String(e.message) }] }));
    expect(r.isError).toBe(true);
  });
});

describe('automations', () => {
  const draft = { alias: 'Coffee at seven', triggers: [{ trigger: 'time', at: '07:00:00' }], actions: [{ action: 'switch.turn_on', target: { entity_id: 'switch.coffee_maker' } }] };
  it('lists and reads', async () => {
    const l: any = await modern.callTool({ name: 'ha_list_automations', arguments: {} });
    expect(l.structuredContent.count).toBe(2);
    const g: any = await modern.callTool({ name: 'ha_get_automation', arguments: { automation: 'porch light at dusk' } });
    expect(g.structuredContent.yaml).toMatch(/alias: Porch light at dusk/);
  });
  it('creates only after a diff preview and confirm', async () => {
    const p: any = await modern.callTool({ name: 'ha_automation_save', arguments: { config: draft } });
    expect(p.structuredContent.status).toBe('needs_confirmation'); expect(p.structuredContent.diff).toMatch(/\+alias: Coffee at seven/); expect(t.mock.automations.size).toBe(2);
    const changed: any = await modern.callTool({ name: 'ha_automation_save', arguments: { config: { ...draft, alias: 'Coffee at six' }, confirm: true, confirm_token: p.structuredContent.confirm_token } });
    expect(changed.isError).toBe(true); expect(t.mock.automations.size).toBe(2);
    const ok: any = await modern.callTool({ name: 'ha_automation_save', arguments: { config: { ...draft, id: p.structuredContent.id }, confirm: true, confirm_token: p.structuredContent.confirm_token } });
    expect(ok.structuredContent.status).toBe('done'); expect(t.mock.automations.get(p.structuredContent.id).alias).toBe('Coffee at seven');
  });
  it('edits with a real diff and keeps a backup', async () => {
    const yaml = 'alias: Porch light at dusk\ntriggers:\n  - trigger: sun\n    event: sunset\n    offset: "-00:15:00"\nactions:\n  - action: light.turn_on\n    target:\n      entity_id: light.reading_lamp_1\n';
    const p: any = await modern.callTool({ name: 'ha_automation_save', arguments: { automation: 'automation.porch_light_at_dusk', yaml } });
    expect(p.structuredContent.status).toBe('needs_confirmation'); expect(p.structuredContent.diff).toMatch(/\+\s+offset: "?-00:15:00/); expect(p.structuredContent.diff).not.toMatch(/-alias/);
    expect(t.mock.automations.get('porch_dusk').triggers[0].offset).toBeUndefined();
    const ok: any = await modern.callTool({ name: 'ha_automation_save', arguments: { automation: 'automation.porch_light_at_dusk', yaml, confirm: true, confirm_token: p.structuredContent.confirm_token } });
    expect(ok.structuredContent.status).toBe('done'); expect(t.mock.automations.get('porch_dusk').triggers[0].offset).toBe('-00:15:00');
    expect(existsSync(ok.structuredContent.backup)).toBe(true); expect(readFileSync(ok.structuredContent.backup, 'utf8')).not.toMatch(/offset/);
  });
  it('refuses a config Home Assistant rejects', async () => {
    const r: any = await modern.callTool({ name: 'ha_automation_save', arguments: { config: { ...draft, alias: 'Bad', actions: [{ action: 'bogus.service' }] } } });
    expect(r.isError).toBe(true); expect(text(r)).toMatch(/bogus/);
  });
  it('deletes only with confirm, after a backup', async () => {
    const p: any = await modern.callTool({ name: 'ha_automation_delete', arguments: { automation: 'Person alert' } });
    expect(p.structuredContent.status).toBe('needs_confirmation'); expect(t.mock.automations.has('person_alert')).toBe(true);
    const no: any = await modern.callTool({ name: 'ha_automation_delete', arguments: { automation: 'Person alert', confirm: true } });
    expect(no.isError).toBe(true); expect(t.mock.automations.has('person_alert')).toBe(true);
    const ok: any = await modern.callTool({ name: 'ha_automation_delete', arguments: { automation: 'Person alert', confirm: true, confirm_token: p.structuredContent.confirm_token } });
    expect(ok.structuredContent.status).toBe('done'); expect(t.mock.automations.has('person_alert')).toBe(false); expect(readFileSync(ok.structuredContent.backup, 'utf8')).toMatch(/Person alert/);
  });
});

describe('live subscriptions', () => {
  it('pushes notifications/resources/updated when an entity changes', async () => {
    const got: string[] = [];
    (modern as any).setNotificationHandler('notifications/resources/updated', (n: any) => { got.push(n.params.uri); });
    const sub = await modern.listen({ resourceSubscriptions: ['ha://entity/light.bedside'] });
    expect(sub.honoredFilter.resourceSubscriptions).toEqual(['ha://entity/light.bedside']);
    t.mock.setState('light.kitchen_cupboards', 'on');
    t.mock.setState('light.bedside', 'on', { brightness: 10 });
    for (let i = 0; i < 40 && !got.length; i++) await sleep(50);
    expect(got).toEqual(['ha://entity/light.bedside']);
    await sub.close();
  });
});

describe('strict arguments', () => {
  it('rejects an unknown argument name instead of silently dropping it', async () => {
    const r: any = await modern.callTool({ name: 'ha_brief', arguments: { rooom: 'Kitchen' } }).catch((e: any) => ({ isError: true, content: [{ type: 'text', text: String(e?.message ?? e) }] }));
    expect(r.isError).toBe(true); expect(JSON.stringify(r.content)).toMatch(/rooom|unrecognized/i);
  });
  it('accepts "area" as an alias of "room" on the briefing', async () => {
    const r: any = await modern.callTool({ name: 'ha_brief', arguments: { area: 'Kitchen' } });
    expect(r.isError).toBeFalsy(); expect(text(r)).toMatch(/Kitchen/);
  });
});

describe('cards', () => {
  const RESOURCE = 'ui://ha/card.html';
  const listed = async (query = '', headers: Record<string, string> = {}) => {
    const r = await fetch(`${base}/ha/${SECRET}/mcp${query}`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }) });
    const body = await r.text(); return JSON.parse(/^\s*\{/.test(body) ? body : /^data: ?(.*)$/m.exec(body)![1]!).result.tools as any[];
  };
  const drawing = (tools: any[]) => tools.filter((x) => x._meta?.ui?.resourceUri || x._meta?.['ui/resourceUri']).map((x) => x.name);
  it('a read asks for no card; a change, a plan and ha_show do', async () => {
    const tools = await listed(); const d = drawing(tools);
    for (const n of ['ha_overview', 'ha_get_state', 'ha_search', 'ha_brief', 'ha_health', 'ha_history', 'ha_todo']) expect(d, n).not.toContain(n);
    for (const n of ['ha_control', 'ha_security', 'ha_automation_save', 'ha_plan', 'ha_plan_run', 'ha_undo', 'ha_show']) expect(d, n).toContain(n);
    expect(tools.every((x) => x._meta.ui.visibility.includes('app'))).toBe(true); // the card view refreshes itself through ha_get_state
  });
  it('a connection can turn every card off, or back on, for itself', async () => {
    expect(drawing(await listed('?cards=none'))).toEqual([]); expect(drawing(await listed('', { 'x-ha-mcp-cards': 'none' }))).toEqual([]);
    const all = await listed('?cards=all'); expect(drawing(all).length).toBe(all.length); expect(all.map((x) => x.name)).not.toContain('ha_show');
  });
  it('ha_show runs a read and hands back its card, checks the arguments, and never changes a list', async () => {
    const r: any = await modern.callTool({ name: 'ha_show', arguments: { tool: 'ha_overview', args: { area: 'Kitchen' } } });
    expect(r.structuredContent.card).toMatchObject({ kind: 'entities', title: 'Kitchen' });
    const bad: any = await modern.callTool({ name: 'ha_show', arguments: { tool: 'ha_overview', args: { room: 'Kitchen' } } }); expect(bad.isError).toBe(true);
    const n = t.mock.calls.length; const todo: any = await modern.callTool({ name: 'ha_show', arguments: { tool: 'ha_todo', args: { action: 'add', item: 'x' } } }); expect(todo.isError).toBe(true); expect(t.mock.calls.length).toBe(n);
  });
  it('the resource the cards point at is still served', async () => { expect((await modern.readResource({ uri: RESOURCE })).contents.length).toBe(1); });
});
