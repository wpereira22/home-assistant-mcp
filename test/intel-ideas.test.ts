// Automation ideas against the mock: complete YAML with a unified diff, validated by Home Assistant, pointing at what
// already exists, and never saved. The only thing an idea is allowed to do on its own is tell the agent to pass the
// YAML to ha_automation_save.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import YAML from 'yaml';
import { setup } from './helpers.js';
import { AFTERNOON, freeze, intelHouse, live, put, settle, thaw } from './intel-fixtures.js';
import { findAnomalies } from '../src/intel/anomalies.js';
import { setIntelConfigFile } from '../src/intel/config.js';
import { buildIdeas, ideasText, type Idea } from '../src/intel/ideas.js';
import type { Suggestion } from '../src/intel/patterns.js';
import { clock, takeSnap } from '../src/intel/util.js';

let t: Awaited<ReturnType<typeof setup>>; let quiet: Map<string, any>; let cfgFile = ''; let ws: any; let rest: any; let writes: string[] = [];
let stored = '';
beforeAll(async () => {
  t = await setup((mock) => {
    intelHouse(mock);
    // an automation the house already has for the kitchen, switched off
    put(mock, 'automation.kitchen_motion_lights', 'off', { friendly_name: 'Motion: Kitchen lights', id: 'kitchen_presence', mode: 'restart' });
    mock.automations.set('kitchen_presence', { id: 'kitchen_presence', alias: 'Motion: Kitchen lights', triggers: [{ trigger: 'state', entity_id: 'binary_sensor.kitchen_occupancy', to: 'off' }], conditions: [], actions: [{ action: 'light.turn_off', target: { entity_id: ['light.kitchen_island'] } }], mode: 'restart' });
  });
  cfgFile = join(t.dir, 'intel.json'); setIntelConfigFile(cfgFile);
  settle(t.ha, AFTERNOON); quiet = freeze(t.ha); ws = t.ha.ws.bind(t.ha); rest = t.ha.rest.bind(t.ha);
  stored = JSON.stringify([...t.mock.automations]);
});
beforeEach(() => {
  clock.now = () => AFTERNOON; thaw(t.ha, quiet); rmSync(cfgFile, { force: true }); t.ha.ws = ws; writes = [];
  t.ha.rest = (async (m: string, p: string, ...a: any[]) => { if (m !== 'GET') writes.push(`${m} ${p}`); return rest(m, p, ...a); }) as any; // any non-GET would be a write
  for (const k of [...t.mock.automations.keys()]) if (k.startsWith('intel_')) t.mock.automations.delete(k);
  t.mock.calls.length = 0; writeFileSync(t.auditFile, '');
});
afterAll(async () => { clock.now = () => Date.now(); t.ha.rest = rest; t.ha.ws = ws; await t.teardown(); });

const set = (id: string, state: string, o: { agoMin?: number; attrs?: Record<string, any> } = {}) => live(t.ha, id, state, { ...o, base: AFTERNOON });
function messy() {
  set('binary_sensor.kitchen_occupancy', 'off', { agoMin: 45 }); set('sensor.hall_switch_battery', '12'); set('camera.porch', 'unavailable', { agoMin: 90 });
  set('cover.garage_door', 'open', { agoMin: 120 }); set('sensor.laundry_humidity', '72');
  set('person.alex', 'not_home', { agoMin: 4 * 1440 }); set('device_tracker.alex_phone', 'not_home', { agoMin: 4 * 1440 });
}
const ideas = async (sug: Suggestion[] = [], limit = 8, fromAnomalies = true): Promise<Idea[]> => { const snap = takeSnap(t.home); return buildIdeas(snap, findAnomalies(snap), sug, limit, fromAnomalies); };
const habit: Suggestion = {
  id: 'time:on:1351:light.bedside', kind: 'time_habit', title: 'Around 10:31 PM on weekdays you turn on Bedside Lamp', why: 'Done by hand on 5 of the last 7 days with history.', confidence: 'medium', at_minute: 1351, weekdays_only: true,
  evidence: { occurrences: 5, of: 7, unit: 'days', days: [], times: [], detail: '1 entity follows this pattern' }, entities: [{ entity_id: 'light.bedside', name: 'Bedside Lamp', action: 'turn_on' }], existing: [],
  try_with: { tool: 'ha_plan', args: { steps: [{ entity: 'light.bedside', action: 'turn_on' }] } }, make_permanent: '',
};
const arrive: Suggestion = {
  ...habit, id: 'arrive:scene.relax_living_room:activated', kind: 'arrive', title: 'After arriving you usually activate Living Room Relax', why: '3 arrivals in the last 7 days.', at_minute: undefined, weekdays_only: undefined,
  evidence: { occurrences: 3, of: 3, unit: 'arrivals', days: [], times: [], detail: 'scene.relax_living_room → activated: 3/3' }, entities: [{ entity_id: 'scene.relax_living_room', name: 'Living Room Relax', action: 'activate' }],
};
/** Nothing was saved, switched or logged. */
function nothingWritten() {
  expect(writes).toEqual([]); expect(t.mock.calls).toEqual([]); expect(JSON.stringify([...t.mock.automations])).toBe(stored);
  expect(readFileSync(t.auditFile, 'utf8')).toBe('');
}

describe('ideas from anomalies', () => {
  it('drafts one automation per problem, each complete, valid, with a diff and the way to save it', async () => {
    messy();
    const list = await ideas();
    expect(list.map((x) => x.id)).toEqual(['intel_presence_stale_device_tracker_alex_phone', 'intel_left_open_cover_garage_door', 'intel_device_offline_alert', 'intel_lights_off_empty_kitchen', 'intel_low_battery_alert', 'intel_high_humidity_alert']);
    for (const x of list) {
      expect(x).toMatchObject({ status: 'new', valid: true, errors: [] });
      const parsed = YAML.parse(x.yaml);
      expect(parsed).toMatchObject({ id: x.id, alias: x.config.alias }); expect(parsed.triggers.length).toBeGreaterThan(0); expect(parsed.actions.length).toBeGreaterThan(0); expect(parsed.description).toMatch(/Proposed by the Home Assistant MCP from: /);
      // a new automation diffs against nothing: every line of the YAML is an addition
      expect(x.diff).toMatch(/^--- .* \(current\)\n\+\+\+ .* \(proposed\)\n@@ -0,0 \+1,\d+ @@\n\+id: intel_/); expect(x.diff.split('\n').slice(3).every((l) => l.startsWith('+'))).toBe(true);
      expect(x.save_with).toEqual({ tool: 'ha_automation_save', args: { yaml: x.yaml } });
      expect(x.why.length).toBeGreaterThan(30); expect(x.from).toMatch(/^[a-z_]+:/);
    }
    nothingWritten();
  });
  it('writes the lights-off automation for the room that was left lit, and points at the disabled one the house already has', async () => {
    messy();
    const x = (await ideas()).find((i) => i.id === 'intel_lights_off_empty_kitchen')!;
    expect(x.config).toMatchObject({
      alias: 'Kitchen: lights off when empty', mode: 'restart',
      triggers: [{ trigger: 'state', entity_id: ['binary_sensor.kitchen_occupancy'], to: 'off', for: { minutes: 20 } }],
      actions: [{ action: 'light.turn_off', target: { area_id: 'kitchen' } }],
    });
    expect(x.why).toMatch(/^Kitchen: 1 light on, room empty for 45 min\. This turns the Kitchen lights off once the room has been empty for 20 minutes/);
    expect(x.similar_existing).toEqual(['automation.kitchen_motion_lights "Motion: Kitchen lights" (disabled: re-enabling it with ha_automation_control may be all that is needed)']);
    expect(ideasText([x])).toMatch(/Similar already in the house: automation\.kitchen_motion_lights/);
  });
  it('only ever notifies about doors, locks and devices: no idea locks, closes, arms or disables anything', async () => {
    messy(); set('lock.front_door', 'unlocked', { agoMin: 30 });
    const list = await ideas();
    const open = list.filter((x) => x.id.startsWith('intel_left_open_'));
    expect(open.map((x) => x.config.alias).sort()).toEqual(['Front Door left unlocked', 'Garage Door left open']);
    for (const x of list) for (const a of x.config.actions) {
      expect(['persistent_notification.create', 'light.turn_off']).toContain(a.action);
      expect(JSON.stringify(a.target ?? {})).not.toMatch(/lock\.|cover\.|alarm_control_panel\.|camera\.|siren\./);
    }
    expect(open[0]!.why).toMatch(/It only tells you: closing or locking stays a decision for a person\./);
    const stale = list.find((x) => x.id.startsWith('intel_presence_stale_'))!;
    expect(stale.config.triggers[0]).toMatchObject({ trigger: 'template' }); expect(stale.config.triggers[0].value_template).toContain('states.device_tracker.alex_phone.last_updated');
    nothingWritten();
  });
  it('has nothing to propose for a healthy house', async () => {
    writeFileSync(cfgFile, JSON.stringify({ ignore_kinds: ['automations'] }));
    expect(await ideas()).toEqual([]); expect(ideasText([])).toMatch(/^No automation ideas right now/);
    nothingWritten();
  });
  it('respects the limit and the thresholds in intel.json', async () => {
    messy(); writeFileSync(cfgFile, JSON.stringify({ battery_low_pct: 15, empty_room_minutes: 30 }));
    const list = await ideas([], 8);
    expect(list.find((x) => x.id === 'intel_low_battery_alert')!.config.triggers[0]).toMatchObject({ trigger: 'numeric_state', below: 15 });
    expect(list.find((x) => x.id === 'intel_lights_off_empty_kitchen')!.config.triggers[0].for).toEqual({ minutes: 30 });
    expect(await ideas([], 2)).toHaveLength(2);
  });
});

describe('ideas from habits', () => {
  it('turns a time habit into a schedule that only runs when someone is home', async () => {
    const [x] = await ideas([habit], 5, false);
    expect(x).toMatchObject({ id: 'intel_habit_2231_bedside_1', status: 'new', valid: true, from: 'time:on:1351:light.bedside' });
    expect(x!.config).toMatchObject({
      triggers: [{ trigger: 'time', at: '22:31:00' }], conditions: [{ condition: 'time', weekday: ['mon', 'tue', 'wed', 'thu', 'fri'] }, { condition: 'state', entity_id: 'person.alex', state: 'home' }],
      actions: [{ action: 'light.turn_on', target: { entity_id: ['light.bedside'] } }], mode: 'single',
    });
    nothingWritten();
  });
  it('builds an arrive routine on the person, or on a house sensor when the tracker is stale', async () => {
    const [x] = await ideas([arrive], 5, false);
    expect(x!.config).toMatchObject({ alias: 'Arrive home routine (from habit)', triggers: [{ trigger: 'state', entity_id: ['person.alex'], to: 'home' }], actions: [{ action: 'scene.turn_on', target: { entity_id: ['scene.relax_living_room'] } }] });
    set('person.alex', 'not_home', { agoMin: 4 * 1440 }); set('device_tracker.alex_phone', 'not_home', { agoMin: 4 * 1440 });
    expect(await ideas([arrive], 5, false)).toEqual([]); // no trustworthy trigger: better no idea than one that never fires
  });
  it('does not turn a weak pattern into an automation', async () => {
    expect(await ideas([{ ...habit, confidence: 'low' }], 5, false)).toEqual([]);
  });
});

describe('against what is already saved', () => {
  it('reports an identical saved automation as already in place, and a different one as a diff of the change', async () => {
    set('sensor.hall_switch_battery', '12'); writeFileSync(cfgFile, JSON.stringify({ ignore_kinds: ['automations'] }));
    const [fresh] = await ideas();
    expect(fresh).toMatchObject({ id: 'intel_low_battery_alert', status: 'new' });
    t.mock.automations.set(fresh!.id, structuredClone(fresh!.config)); // as if the person had saved it through ha_automation_save
    const [same] = await ideas();
    expect(same).toMatchObject({ status: 'already_in_place', diff: '', save_with: null }); expect(ideasText([same!])).toMatch(/\[already in place; Home Assistant accepts it\]\n.*\n   \(identical to the automation that is already saved\)/);
    t.mock.automations.set(fresh!.id, { ...structuredClone(fresh!.config), triggers: [{ trigger: 'numeric_state', entity_id: ['sensor.hall_switch_battery'], below: 5 }] });
    const [changed] = await ideas();
    expect(changed!.status).toBe('changes_existing'); expect(changed!.diff).toMatch(/\n-\s+below: 5\n\+\s+below: 20/);
    expect(changed!.save_with).toEqual({ tool: 'ha_automation_save', args: { automation: 'intel_low_battery_alert', yaml: changed!.yaml } });
    expect(writes).toEqual([]);
  });
  it('marks an idea Home Assistant rejects as invalid and gives no way to save it', async () => {
    set('sensor.hall_switch_battery', '12');
    t.ha.ws = (async (m: any) => (m.type === 'validate_config' ? { triggers: { valid: false, error: 'Entity sensor.gone is neither a valid entity ID nor a valid UUID' }, conditions: { valid: true }, actions: { valid: true } } : ws(m))) as any;
    const x = (await ideas()).find((i) => i.id === 'intel_low_battery_alert')!;
    expect(x).toMatchObject({ valid: false, save_with: null }); expect(x.errors[0]).toMatch(/^triggers: Entity sensor\.gone/);
    expect(ideasText([x])).toMatch(/INVALID, do not save: triggers: Entity sensor\.gone/); expect(ideasText([x])).not.toMatch(/Save with:/);
    t.ha.ws = (async (m: any) => { if (m.type === 'validate_config') throw new Error('not connected'); return ws(m); }) as any;
    expect((await ideas()).find((i) => i.id === 'intel_low_battery_alert')).toMatchObject({ valid: false, save_with: null });
    nothingWritten();
  });
  it('says in so many words that nothing is saved and how to keep an idea', async () => {
    messy();
    const text = ideasText(await ideas([], 3));
    expect(text).toMatch(/^3 automation ideas\. NOTHING IS SAVED: each is a draft with a diff\. To keep one, show the person its diff and pass its yaml to ha_automation_save, which previews again and needs their yes\./);
    expect(text).toMatch(/Save with: ha_automation_save \{"yaml":"<ideas\[0\]\.yaml>"\}/); expect(text).toMatch(/\+\+\+ .* \(proposed\)/);
  });
});
