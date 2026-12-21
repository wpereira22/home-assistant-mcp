// The intelligence layer end to end over HTTP with the official client, through the same factory the live server
// uses: tools with their annotations, a plan previewed and run by id, a sensitive step handed back and then confirmed
// through the tool the answer names, resources and prompts.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { setup } from './helpers.js';
import { intelHouse, until } from './intel-fixtures.js';
import { createFactory } from '../src/server.js';
import { createHttp } from '../src/http.js';
import { setIntelConfigFile } from '../src/intel/config.js';
import { INTEL_NOTIFY_URIS, INTEL_PROMPTS, INTEL_URI } from '../src/intel/index.js';

const SECRET = 'testsecret_abcdefghijklmnopqrstuvwxyz_0123456789';
const TOOLS = ['ha_brief', 'ha_anomalies', 'ha_suggest', 'ha_plan', 'ha_plan_run', 'ha_automation_ideas'];
let t: Awaited<ReturnType<typeof setup>>; let http: ReturnType<typeof createHttp>; let handler: ReturnType<typeof createMcpHandler>; let c: Client;
const text = (r: any) => r.content.find((x: any) => x.type === 'text').text as string;
const call = (name: string, args: Record<string, unknown> = {}) => c.callTool({ name, arguments: args }) as Promise<any>;
const calls = () => t.mock.calls.map((x) => `${x.domain}.${x.service} ${[].concat(x.target?.entity_id ?? []).join(',')}`);

beforeAll(async () => {
  t = await setup(intelHouse);
  setIntelConfigFile(join(t.dir, 'intel.json'));
  const connector = join(t.dir, 'connector.json');
  writeFileSync(connector, JSON.stringify({ secret: SECRET, publicBase: 'https://example.test' }));
  handler = createMcpHandler(createFactory(t.home, '<!doctype html><p>card</p>'), { legacy: 'stateless' });
  http = createHttp({ handler, health: () => ({ ha_connected: t.ha.connected }), connectorFile: connector, port: 0 });
  c = new Client({ name: 'vitest-intel', version: '1.0.0' });
  await c.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${await http.listen()}/ha/${SECRET}/mcp`)));
});
afterAll(async () => { await c?.close().catch(() => {}); await handler.close(); http.server.closeAllConnections(); http.server.close(); await t.teardown(); });

describe('what the server offers', () => {
  it('lists the six tools: five that only read or preview, and one that writes', async () => {
    const tools = (await c.listTools()).tools; const by = new Map(tools.map((x) => [x.name, x]));
    expect(tools.map((x) => x.name)).toEqual(expect.arrayContaining(TOOLS)); expect(new Set(tools.map((x) => x.name)).size).toBe(tools.length);
    for (const n of TOOLS) {
      const tool = by.get(n)!;
      expect(tool.description!.length).toBeGreaterThan(150); expect(tool.outputSchema).toBeTruthy(); expect(tool.annotations!.title).toBeTruthy();
      expect([n, tool.annotations!.readOnlyHint]).toEqual([n, n !== 'ha_plan_run']); expect(tool.annotations!.destructiveHint).toBe(false);
    }
    expect(by.get('ha_plan')!.description).toMatch(/CHANGES NOTHING: read the plan back, and after the person says go call ha_plan_run/); expect(by.get('ha_plan_run')!.description).toMatch(/NEVER run here/);
    expect(by.get('ha_automation_ideas')!.description).toMatch(/It NEVER saves/);
  });
  it('serves the status and anomaly resources and a briefing per room', async () => {
    const listed = (await c.listResources()).resources.map((r) => r.uri);
    expect(listed).toEqual(expect.arrayContaining([INTEL_URI.status, INTEL_URI.anomalies, INTEL_URI.room('kitchen'), INTEL_URI.room('living_room')]));
    expect(INTEL_NOTIFY_URIS).toEqual(['ha://intel/status', 'ha://intel/anomalies']);
    const status = JSON.parse(((await c.readResource({ uri: INTEL_URI.status })).contents[0] as any).text);
    expect(status).toMatchObject({ scope: 'home', someone_home: true, lights: { on: 2 } }); expect(status.text).toMatch(/Alex is home/);
    const an = JSON.parse(((await c.readResource({ uri: INTEL_URI.anomalies })).contents[0] as any).text);
    expect(an).toMatchObject({ total: an.flags.length, by_severity: expect.any(Object) }); expect(an.text.length).toBeGreaterThan(10);
    const k = JSON.parse(((await c.readResource({ uri: 'ha://intel/room/kitchen' })).contents[0] as any).text);
    expect(k).toMatchObject({ scope: 'room', room: { id: 'kitchen', name: 'Kitchen' }, lights: { total: 3 } });
    await expect(c.readResource({ uri: 'ha://intel/room/observatory' })).rejects.toThrow(/unknown room/);
    expect((await c.listResourceTemplates()).resourceTemplates.map((x) => x.uriTemplate)).toContain('ha://intel/room/{area_id}');
  });
  it('offers the four prompts, each of which previews before it acts', async () => {
    const names = (await c.listPrompts()).prompts.map((p) => p.name);
    expect(names).toEqual(expect.arrayContaining([...INTEL_PROMPTS])); expect(new Set(names).size).toBe(names.length);
    const bed: any = await c.getPrompt({ name: 'bedtime', arguments: { keep_on: 'bedroom lamp' } });
    expect(bed.messages[0].content.text).toMatch(/Call ha_plan with intent "I'm heading to bed" and keep_on "bedroom lamp"\. Read me the plan .* wait for my go\. Then call ha_plan_run with the plan_id\./);
    expect(bed.messages[0].content.text).toMatch(/never confirm for me/); expect(bed.messages[0].content.text).toMatch(/Leave speaker volume and grouping alone\./);
    for (const n of ['leaving', 'arriving']) expect(((await c.getPrompt({ name: n })) as any).messages[0].content.text).toMatch(/ha_plan .*wait for my go/);
    const weekly: any = await c.getPrompt({ name: 'weekly_house_check' });
    expect(weekly.messages[0].content.text).toMatch(/change nothing\..*ha_brief.*ha_anomalies.*ha_suggest.*ha_automation_ideas.*Do not save, enable, disable or switch anything/);
  });
});

describe('read tools', () => {
  it('ha_brief answers for the house and for a room, and names the rooms when it cannot find one', async () => {
    const n = t.mock.calls.length;
    const b = await call('ha_brief', { flavour: 'now' });
    expect(text(b)).toMatch(/Alex is home\. Occupied: Kitchen and Living Room\. 2 lights are on/);
    expect(b.structuredContent).toMatchObject({ ok: true, scope: 'home', flavour: 'now', card: { kind: 'overview' } });
    const r = await call('ha_brief', { room: 'kitchen' });
    expect(text(r)).toMatch(/^Kitchen, .*Someone is here/); expect(r.structuredContent.room).toEqual({ id: 'kitchen', name: 'Kitchen' });
    const bad = await call('ha_brief', { room: 'observatory' });
    expect(bad.isError).toBe(true); expect(text(bad)).toMatch(/No room matches "observatory"\. Rooms: Bedroom, Garage, Kitchen, Living Room/);
    expect(t.mock.calls.length).toBe(n);
  });
  it('ha_anomalies ranks what it finds and every next step names a tool this server has', async () => {
    t.mock.setState('cover.garage_door', 'open'); t.mock.setState('sensor.hall_switch_battery', '4'); t.mock.setState('camera.porch', 'unavailable');
    await until(() => t.ha.states.get('camera.porch')?.state === 'unavailable');
    writeFileSync(join(t.dir, 'intel.json'), JSON.stringify({ open_minutes: 0, offline_min_minutes: 0 }));
    const a = await call('ha_anomalies', { limit: 2 });
    expect(a.structuredContent).toMatchObject({ ok: true, shown: 2, card: { kind: 'list', title: 'Needs attention' } });
    const flags = a.structuredContent.flags as any[];
    expect(flags.map((f) => f.kind)).toEqual(expect.arrayContaining(['open', 'low_battery', 'offline'])); expect(a.structuredContent.total).toBe(flags.length);
    const names = new Set((await c.listTools()).tools.map((x) => x.name));
    for (const f of flags) expect([f.next.tool, names.has(f.next.tool)]).toEqual([f.next.tool, true]);
    expect(text(a).match(/\n\d\. \[/g)).toHaveLength(2);
    expect((await call('ha_anomalies', { kinds: ['low_battery'] })).structuredContent.flags.map((f: any) => f.kind)).toEqual(['low_battery']);
    expect((await call('ha_anomalies', { room: 'atlantis' })).isError).toBe(true);
    t.mock.setState('cover.garage_door', 'closed'); t.mock.setState('sensor.hall_switch_battery', '80'); t.mock.setState('camera.porch', 'idle');
    await until(() => t.ha.states.get('camera.porch')?.state === 'idle');
    writeFileSync(join(t.dir, 'intel.json'), '{}');
  });
  it('ha_suggest and ha_automation_ideas answer on a house with no history and save nothing', async () => {
    const before = JSON.stringify([...t.mock.automations]); const n = t.mock.calls.length;
    const s = await call('ha_suggest', { days: 3 });
    expect(s.structuredContent).toMatchObject({ ok: true, count: 0, suggestions: [], quality: { days_requested: 3, events: 0 } }); expect(text(s)).toMatch(/^No repeated manual patterns found: no history/);
    t.mock.setState('sensor.hall_switch_battery', '9'); await until(() => t.ha.states.get('sensor.hall_switch_battery')?.state === '9');
    const i = await call('ha_automation_ideas', { focus: 'anomalies' });
    expect(i.structuredContent).toMatchObject({ ok: true, saved: false, card: { kind: 'diff', subtitle: 'Drafts only. Nothing is saved.' } });
    const idea = (i.structuredContent.ideas as any[]).find((x) => x.id === 'intel_low_battery_alert');
    expect(idea).toMatchObject({ status: 'new', valid: true, save_with: { tool: 'ha_automation_save' } }); expect(text(i)).toMatch(/NOTHING IS SAVED/); expect(i.structuredContent.card.diff).toMatch(/\+alias: Low battery alert/);
    expect(JSON.stringify([...t.mock.automations])).toBe(before); expect(t.mock.calls.length).toBe(n);
    // handing the YAML to ha_automation_save is what previews it for real, and even that saves nothing without a yes
    const save = await call('ha_automation_save', idea.save_with.args);
    expect(save.structuredContent).toMatchObject({ status: 'needs_confirmation', requires_confirmation: true, create: true, id: 'intel_low_battery_alert' }); expect(text(save)).toMatch(/^NOT SAVED\. Proposed new automation "Low battery alert"/);
    expect(JSON.stringify([...t.mock.automations])).toBe(before);
    t.mock.setState('sensor.hall_switch_battery', '80'); await until(() => t.ha.states.get('sensor.hall_switch_battery')?.state === '80');
  });
});

describe('plan, then run', () => {
  it('previews without changing anything, runs by id, and refuses to run twice', async () => {
    const n = t.mock.calls.length;
    const p = await call('ha_plan', { intent: 'everything off except the bedroom' });
    expect(p.structuredContent).toMatchObject({ ok: true, status: 'preview', changed_nothing: true, intent: 'all_off', will_run: ['s1', 's2', 's3'], needs_confirmation: [], card: { kind: 'list', subtitle: 'Preview. Nothing has changed.' } });
    expect(text(p)).toMatch(/^PREVIEW, nothing has changed\./); expect(t.mock.calls.length).toBe(n);
    const id = p.structuredContent.plan_id as string;
    const r = await call('ha_plan_run', { plan_id: id });
    expect(r.structuredContent).toMatchObject({ ok: true, status: 'done', plan_id: id, requires_confirmation: false, still_on: { lights: 0 } }); expect(r.structuredContent.write_ids).toHaveLength(3);
    expect(calls().slice(n)).toEqual(['light.turn_off light.kitchen_island', 'light.turn_off light.reading_lamp_2', 'media_player.media_pause media_player.living_room_speaker']);
    const again = await call('ha_plan_run', { plan_id: id });
    expect(again.isError).toBe(true); expect(text(again)).toMatch(/Not run: this plan already ran/); expect(t.mock.calls.length).toBe(n + 3);
    // the write ids undo the plan through the ordinary undo tool
    const undo = await call('ha_undo', { write_id: r.structuredContent.write_ids[0] });
    expect(undo.isError).toBeFalsy(); await until(() => t.ha.states.get('light.kitchen_island')?.state === 'on');
    const log = readFileSync(t.auditFile, 'utf8');
    expect(log.split('\n').filter((l) => l.includes(`plan ${id}`)).length).toBeGreaterThanOrEqual(5); // preview, three steps, closing line
  });
  it('hands a lock step back instead of running it; the person\'s yes goes through the tool the answer names', async () => {
    const n = t.mock.calls.length;
    const p = await call('ha_plan', { steps: [{ entity: 'front door', action: 'unlock', why: 'let the plumber in' }, { entity: 'bedside lamp', action: 'turn_on' }] });
    expect(p.structuredContent).toMatchObject({ status: 'preview', will_run: ['s1'], needs_confirmation: ['s2'], card: { tone: 'warn' } }); expect(JSON.stringify(p.structuredContent)).not.toMatch(/confirm_token/);
    const r = await call('ha_plan_run', { plan_id: p.structuredContent.plan_id });
    expect(calls().slice(n)).toEqual(['light.turn_on light.bedside']); expect(t.ha.states.get('lock.front_door')!.state).toBe('locked');
    expect(r.structuredContent).toMatchObject({ ok: true, status: 'partial', requires_confirmation: true });
    const pending = r.structuredContent.needs_confirmation[0];
    expect(pending).toMatchObject({ step: 's2', action: 'lock.unlock', status: 'needs_confirmation', confirm_with: { tool: 'ha_security', args: { entity: 'lock.front_door', action: 'unlock', confirm: true } } });
    expect(text(r)).toMatch(/s2\. NEEDS A YES, not run: Unlock Front Door/);
    const yes = await call(pending.confirm_with.tool, pending.confirm_with.args);
    expect(yes.isError).toBeFalsy(); await until(() => t.ha.states.get('lock.front_door')?.state === 'unlocked');
    expect(calls().slice(n)).toEqual(['light.turn_on light.bedside', 'lock.unlock lock.front_door']);
  });
  it('plans a relax routine as the room scene alone', async () => {
    t.mock.setState('light.reading_lamp_2', 'on'); await until(() => t.ha.states.get('light.reading_lamp_2')?.state === 'on');
    const p = await call('ha_plan', { intent: 'time to relax' });
    expect(p.structuredContent).toMatchObject({ intent: 'relax', room: 'Living Room', will_run: ['s1'], optional: [] });
  });
  it('explains itself when it is given nothing, an unknown intent, or a bad plan id', async () => {
    const n = t.mock.calls.length;
    const none = await call('ha_plan', {});
    expect(none.isError).toBe(true); expect(text(none)).toMatch(/Give "intent" \(what the person said\) or explicit "steps"/);
    const odd = await call('ha_plan', { intent: 'make it feel like a spaceship' });
    expect(odd.isError).toBe(true); expect(text(odd)).toMatch(/Known intents: bedtime/);
    const bad = await call('ha_plan_run', { plan_id: 'p_zzzzzzzz_0123456789ab.AAAAAAAAAAAAAAAA' });
    expect(bad.isError).toBe(true); expect(text(bad)).toMatch(/Not run: plan id not recognised .*call ha_plan again/);
    expect(t.mock.calls.length).toBe(n);
  });
});
