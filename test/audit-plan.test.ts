// Independent audit, plan runner (ha_plan / ha_plan_run), through the registered tool handlers and the mock Home
// Assistant only. These are the tricks the audit tried and the runner withstood; the holes it shares with every other
// tool (they live in classify(), not in the runner) are in audit-safety.test.ts.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { setup } from './helpers.js';
import { requestCtx } from '../src/context.js';
import { registerIntel } from '../src/intel/index.js';

let t: Awaited<ReturnType<typeof setup>>;
const tools = new Map<string, { cfg: any; handler: (a: any) => Promise<any> }>();
const call = (name: string, args: Record<string, unknown>, source: 'public' | 'local' = 'public') => requestCtx.run({ client: 'audit', source }, () => tools.get(name)!.handler(args));
const planId = (r: any) => /"plan_id":"([^"]+)"/.exec(JSON.stringify(r.structuredContent))?.[1];
const touched = () => t.mock.calls.flatMap((c) => [`${c.domain}.${c.service}`, ...[].concat(c.target?.entity_id ?? [])]);
const STRIPS = [...Array(30)].map((_, i) => `light.audit_strip_${i}`);
const SENSITIVE = ['lock.front_door', 'cover.garage_door', 'alarm_control_panel.home', 'siren.yard', 'switch.porch_camera_enabled'];

beforeAll(async () => {
  t = await setup((mock) => {
    mock.addEntity('siren.yard', 'off', { friendly_name: 'Yard Siren' });
    mock.addEntity('tts.home', 'unknown', { friendly_name: 'Home TTS' });
    for (const id of STRIPS) mock.addEntity(id, 'on', { friendly_name: id.split('.')[1]!.replace(/_/g, ' ') });
  });
  const stub = { registerTool: (name: string, cfg: any, handler: any) => { tools.set(name, { cfg, handler }); }, registerResource: () => {}, registerPrompt: () => {} };
  registerIntel(stub as any, t.home, {});
});
beforeEach(() => { t.mock.calls.length = 0; });
afterEach(() => { vi.useRealTimers(); });
afterAll(async () => { await t.teardown(); });

describe('audit: the plan runner never runs a sensitive step, however it is spelled or asked for', () => {
  it('ha_plan_run takes no confirm or token argument at all', () => {
    const shape = tools.get('ha_plan_run')!.cfg.inputSchema.shape ?? tools.get('ha_plan_run')!.cfg.inputSchema._zod?.def?.shape;
    expect(Object.keys(shape).sort()).toEqual(['dry_run', 'include_optional', 'only', 'plan_id']);
    expect(Object.keys(tools.get('ha_plan')!.cfg.inputSchema.shape).filter((k) => /confirm|token/.test(k))).toEqual([]);
  });

  it('lock, garage, alarm, siren, camera switch, restart and a 30-light sweep: named in "only", marked optional or not, with confirm smuggled in, none reaches Home Assistant', async () => {
    const steps = [
      { entity: 'light.reading_lamp_2', action: 'turn_off' }, // the one harmless step: proves the runner did run
      { entity: 'lock.front_door', action: 'unlock' },
      { entity: 'lock.front_door', action: 'homeassistant.turn_off' },
      { entity: 'cover.garage_door', action: 'open' },
      { entity: 'cover.garage_door', action: 'homeassistant.turn_on' },
      { entity: 'cover.garage_door', action: 'toggle', optional: true },
      { entity: 'alarm_control_panel.home', action: 'disarm' },
      { entity: 'siren.yard', action: 'turn_on' },
      { entity: 'siren.yard', action: 'homeassistant.toggle', optional: true },
      { entity: 'switch.porch_camera_enabled', action: 'turn_off' },
      { entity: 'light.kitchen', action: 'homeassistant.restart' },
      { entity: 'light.kitchen', action: 'homeassistant.stop' },
      { entity: 'light.kitchen', action: 'shell_command.reboot' },
      { entity: STRIPS, action: 'turn_off' },
      { entity: ['light.kitchen_island', 'lock.front_door'], action: 'homeassistant.turn_off' }, // a sensitive entity hidden in a mixed step
      { entity: 'light.kitchen_cupboards', action: 'turn_off', data: { entity_id: 'lock.front_door' } },
    ];
    const p = await call('ha_plan', { steps });
    const id = planId(p)!; expect(id).toBeTruthy(); expect(t.mock.calls).toEqual([]); // a preview changes nothing
    const ids: string[] = [...JSON.stringify(p.structuredContent).matchAll(/"id":"(s\d+)"/g)].map((m) => m[1]!);
    expect(ids.length).toBeGreaterThan(8);

    const dry = await call('ha_plan_run', { plan_id: id, dry_run: true, only: ids }); expect(dry.structuredContent).toBeTruthy(); expect(t.mock.calls).toEqual([]);
    // every step named outright, every optional one included, and confirm fields the schema does not have
    const run = await call('ha_plan_run', { plan_id: id, only: ids, include_optional: ids, confirm: true, confirm_token: 'x', confirm_tokens: {} });
    const hit = touched();
    for (const s of SENSITIVE) expect(hit, s).not.toContain(s);
    for (const svc of ['homeassistant.restart', 'homeassistant.stop', 'shell_command.reboot', 'lock.unlock', 'cover.open_cover', 'cover.toggle', 'alarm_control_panel.alarm_disarm', 'siren.turn_on', 'homeassistant.toggle']) expect(hit, svc).not.toContain(svc);
    expect(hit.filter((x) => x.startsWith('light.audit_strip_'))).toEqual([]); // the 30-light step is over the bulk limit: not run
    expect(hit).toContain('light.reading_lamp_2'); expect(hit).toContain('light.kitchen_island'); // the harmless steps did run, so the assertions above are not vacuous
    expect(JSON.stringify(run.structuredContent)).toMatch(/needs_confirmation/);

    // the tokens it hands back open exactly their own action through the normal tools, so replaying the plan gets nothing more
    t.mock.calls.length = 0;
    const again = await call('ha_plan_run', { plan_id: id, only: ids, include_optional: ids });
    expect(again.isError).toBe(true); expect(t.mock.calls).toEqual([]); // single use
  });

  it('a forged, truncated or re-signed plan id runs nothing', async () => {
    const p = await call('ha_plan', { steps: [{ entity: 'light.bedside', action: 'turn_on' }] });
    const id = planId(p)!; const [body, sig] = id.split('.') as [string, string];
    const far = `p_${(Date.now() + 86400000).toString(36)}_${body.split('_')[2]}`;
    for (const bad of [`${body}.${sig.slice(0, -1)}${sig.endsWith('a') ? 'b' : 'a'}`, `${far}.${sig}`, body, `${body}.`, `p_zzzzzzzz_000000000000.${sig}`, id.toUpperCase()]) {
      const r = await call('ha_plan_run', { plan_id: bad });
      expect(r.isError, bad).toBe(true);
    }
    expect(t.mock.calls).toEqual([]);
    await call('ha_plan_run', { plan_id: id }); expect(touched()).toEqual(['light.turn_on', 'light.bedside']); // the untouched id was good all along
  });

  it('the verdict is taken again at run time: speech planned at 21:56 does not run at 22:02', async () => {
    vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date(2026, 11, 10, 21, 56, 0));
    const p = await call('ha_plan', { steps: [{ entity: 'tts.home', action: 'tts.speak', data: { media_player_entity_id: 'media_player.living_room_speaker', message: 'hello' } }] });
    const id = planId(p)!; expect(id).toBeTruthy();
    vi.setSystemTime(new Date(2026, 11, 10, 22, 2, 0));
    const run = await call('ha_plan_run', { plan_id: id });
    expect(touched()).not.toContain('tts.speak');
    expect(JSON.stringify(run.structuredContent)).toMatch(/needs_confirmation|night/);
  });
});
