// Anomaly flags against the mock: every kind fires on the right evidence and stays quiet otherwise; ranking, filters
// and the thresholds in intel.json. The clock is pinned and every "since when" is written by the test, so nothing
// here depends on the time of day the suite runs.
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { appendFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setup } from './helpers.js';
import { AFTERNOON, NIGHT, MIN, freeze, ignoredWrite, intelHouse, live, settle, thaw } from './intel-fixtures.js';
import { KINDS, anomalyText, findAnomalies, type Anomaly } from '../src/intel/anomalies.js';
import { setIntelConfigFile } from '../src/intel/config.js';
import { clock, takeSnap } from '../src/intel/util.js';

let t: Awaited<ReturnType<typeof setup>>; let quiet: Map<string, any>; let cfgFile = ''; let now = AFTERNOON;
beforeAll(async () => {
  t = await setup(intelHouse);
  cfgFile = join(t.dir, 'intel.json'); setIntelConfigFile(cfgFile);
  quiet = freeze(t.ha); at(AFTERNOON);
});
afterEach(() => { rmSync(cfgFile, { force: true }); writeFileSync(t.auditFile, ''); at(AFTERNOON); });
afterAll(async () => { clock.now = () => Date.now(); await t.teardown(); });

/** Resets the house to quiet, as seen at `base`. */
function at(base: number) { now = base; thaw(t.ha, quiet); settle(t.ha, base); clock.now = () => base; }
const set = (id: string, state: string, o: { agoMin?: number; reportedAgoMin?: number; attrs?: Record<string, any> } = {}) => live(t.ha, id, state, { ...o, base: now });
const all = (o?: Parameters<typeof findAnomalies>[1]) => findAnomalies(takeSnap(t.home), o);
const of = (kind: string): Anomaly[] => all().flags.filter((f) => f.kind === kind);
const iso = (agoMin: number) => new Date(now - agoMin * MIN).toISOString();
const ids = (f: Anomaly) => f.evidence.map((e) => e.entity_id);
/** Every flag must be usable on its own: words, evidence with a time, and a concrete next step. */
function wellFormed(f: Anomaly) {
  expect(f.title.length).toBeGreaterThan(8); expect(f.explanation.length).toBeGreaterThan(20);
  expect(f.evidence.length).toBeGreaterThan(0);
  for (const e of f.evidence) { expect(e.entity_id).toMatch(/^[a-z_]+\.[a-z0-9_]+$/); expect(Date.parse(e.since!)).toBeGreaterThan(0); }
  expect(f.next.say.length).toBeGreaterThan(10); expect(f.next.tool).toMatch(/^ha_/); expect(f.next.args).toBeTypeOf('object');
  expect(['high', 'medium', 'low']).toContain(f.severity);
}

describe('a healthy house', () => {
  it('raises nothing by day or by night, and says so', () => {
    expect(all().flags.map((f) => f.id)).toEqual([]);
    expect(anomalyText(all(), 8)).toMatch(/^Nothing unusual/);
    at(NIGHT);
    expect(all().flags.map((f) => f.id)).toEqual([]);
  });
});

describe('devices offline', () => {
  it('flags an important device that has been unavailable long enough, with since-when and a next call', () => {
    set('camera.porch', 'unavailable', { agoMin: 90 });
    const [f] = of('offline'); wellFormed(f!);
    expect(f).toMatchObject({ id: 'offline:camera.porch', severity: 'medium', title: 'Porch camera is offline', since: iso(90) });
    expect(f!.evidence[0]).toMatchObject({ entity_id: 'camera.porch', state: 'unavailable', since: iso(90) });
    expect(f!.next).toMatchObject({ tool: 'ha_get_state', args: { entity: 'camera.porch' } }); expect(f!.next.say).toMatch(/^Check the power and network of Porch camera, then reload its integration/);
    expect(of('offline')).toHaveLength(1);
  });
  it('stays quiet for a blip shorter than the threshold', () => {
    set('camera.porch', 'unavailable', { agoMin: 10 });
    expect(of('offline')).toEqual([]);
  });
  it('reports a device whose every entity is dead once, under the device name', () => {
    for (const id of ['camera.porch', 'switch.porch_camera_enabled', 'switch.porch_detection']) set(id, 'unavailable', { agoMin: 200 });
    const fl = of('offline'); expect(fl).toHaveLength(1);
    expect(fl[0]!.title).toBe('Porch Camera is offline'); expect(ids(fl[0]!).sort()).toEqual(['camera.porch', 'switch.porch_camera_enabled', 'switch.porch_detection']);
    expect(fl[0]!.explanation).toMatch(/together with 2 related entities/);
  });
  it('rates a dead lamp low and words it like a person would', () => {
    set('light.bedside', 'unavailable', { agoMin: 300 });
    expect(of('offline')[0]).toMatchObject({ severity: 'low', title: 'Bedside Lamp is offline', room: 'Bedroom' });
  });
  it('recognises a dead duplicate of a working entity', () => {
    set('media_player.den_speaker_2', 'unavailable', { agoMin: 600 });
    const [f] = of('offline'); wellFormed(f!);
    expect(f).toMatchObject({ id: 'offline:duplicates', severity: 'low' }); expect(f!.title).toMatch(/1 dead duplicate entry: Den Speaker/);
    expect(f!.evidence[0]).toMatchObject({ entity_id: 'media_player.den_speaker_2', note: 'working twin: media_player.den_speaker' });
  });
  it('rolls small dead devices into one low flag named by what their entities share', () => {
    set('sensor.attic_probe_temperature', 'unavailable', { agoMin: 120 }); set('sensor.attic_probe_humidity', 'unavailable', { agoMin: 120 });
    const fl = of('offline'); expect(fl).toHaveLength(1);
    expect(fl[0]).toMatchObject({ id: 'offline:other', severity: 'low' }); expect(fl[0]!.title).toBe('1 minor device not reporting: Attic Probe');
    at(AFTERNOON); set('sensor.attic_probe_humidity', 'unavailable', { agoMin: 120 }); // one dead sensor on a device that still reports is not a dead device
    expect(of('offline')[0]!.title).toBe('1 sensor unavailable on devices that otherwise work');
  });
});

describe('accepts commands, never responds', () => {
  const note = (id: string, agoMin: number, action?: string) => appendFileSync(t.auditFile, ignoredWrite(id, iso(agoMin), action) + '\n');
  it('flags lights whose commands were accepted and ignored, citing the audit notes and the status sensor', () => {
    note('light.garden_1', 10); note('light.garden_2', 9); note('light.garden_1', 4); note('light.garden_2', 3);
    const [f] = of('unresponsive'); wellFormed(f!);
    expect(f).toMatchObject({ id: 'unresponsive:light.garden_1+light.garden_2', severity: 'medium', title: 'Garden 1 and Garden 2 accept commands but never respond' });
    expect(f!.explanation).toMatch(/accepted 4 commands to Garden 1 and Garden 2 without error, but the state never moved/);
    expect(f!.evidence[0]).toMatchObject({ entity_id: 'light.garden_1', state: 'off' });
    expect(f!.evidence[0]!.note).toMatch(/2 ignored commands \(light\.turn_on\).*sensor\.garden_1_status still says "Available"/);
    expect(f!.next).toMatchObject({ tool: 'ha_history', args: { entity: ['light.garden_1', 'light.garden_2'] } }); expect(f!.next.say).toMatch(/^Check power and Wi-Fi at Garden 1 and Garden 2\. Until they answer, do not tell anyone a command to them worked\./);
  });
  it('is only a low flag after a single ignored command on a recently active device', () => {
    note('light.garden_1', 10);
    expect(of('unresponsive')[0]).toMatchObject({ severity: 'low', id: 'unresponsive:light.garden_1' });
  });
  it('is a medium flag after one ignored command when the device has not moved for weeks while others have', () => {
    set('light.garden_1', 'off', { agoMin: 9 * 1440 }); note('light.garden_1', 10);
    const [f] = of('unresponsive');
    expect(f!.severity).toBe('medium'); expect(f!.explanation).toMatch(/last real change was 9 days ago, while \d+ of \d+ other lights changed in the last two days/);
  });
  it('stays quiet once the device has answered since, without any notes, and for scripts', () => {
    expect(of('unresponsive')).toEqual([]);
    note('light.garden_1', 30); set('light.garden_1', 'on', { agoMin: 5 });
    note('script.good_night', 12, 'script.turn_on'); note('script.good_night', 6, 'script.turn_on');
    expect(of('unresponsive')).toEqual([]);
  });
  it('honours unresponsive_min_notes from intel.json', () => {
    note('light.garden_1', 10); note('light.garden_1', 4);
    writeFileSync(cfgFile, JSON.stringify({ unresponsive_min_notes: 3 }));
    expect(of('unresponsive')).toEqual([]);
  });
});

describe('doors, windows, garage and locks', () => {
  it('flags a front door open past the threshold and stays quiet before it', () => {
    set('binary_sensor.front_door_contact', 'on', { agoMin: 5 });
    expect(of('open')).toEqual([]);
    set('binary_sensor.front_door_contact', 'on', { agoMin: 25 });
    const [f] = of('open'); wellFormed(f!);
    expect(f).toMatchObject({ id: 'open:binary_sensor.front_door_contact', severity: 'medium', title: 'Front Door Contact has been open for 25 min', since: iso(25) });
    expect(f!.next.tool).toBe('ha_history');
  });
  it('rates a window lower than a door, and higher once it has been open for an hour', () => {
    set('binary_sensor.kitchen_window', 'on', { agoMin: 30 });
    expect(of('open')[0]).toMatchObject({ severity: 'low', room: 'Kitchen' });
    set('binary_sensor.kitchen_window', 'on', { agoMin: 90 });
    expect(of('open')[0]!.severity).toBe('medium');
  });
  it('rates an open garage door high after an hour and points at the confirmed close', () => {
    set('cover.garage_door', 'open', { agoMin: 120 });
    const [f] = of('open'); wellFormed(f!);
    expect(f).toMatchObject({ severity: 'high', title: 'Garage Door has been open for 2 h' });
    expect(f!.next).toMatchObject({ tool: 'ha_cover', args: { entity: 'cover.garage_door', action: 'close' } }); expect(f!.next.say).toMatch(/clear yes/);
  });
  it('rates an unlocked door high in the middle of the night', () => {
    at(NIGHT); set('lock.front_door', 'unlocked', { agoMin: 15 });
    const [f] = of('open');
    expect(f).toMatchObject({ severity: 'high', title: 'Front Door has been unlocked for 15 min' }); expect(f!.explanation).toMatch(/middle of the night/);
    expect(f!.next).toMatchObject({ tool: 'ha_security', args: { entity: 'lock.front_door', action: 'lock' } });
  });
  it('raises a window when nobody is home, and never flags open blinds', () => {
    set('person.alex', 'not_home', { agoMin: 60 }); set('device_tracker.alex_phone', 'not_home', { agoMin: 60 });
    for (const s of ['kitchen', 'living_room']) set(`binary_sensor.${s}_occupancy`, 'off', { agoMin: 50 });
    set('binary_sensor.kitchen_window', 'on', { agoMin: 15 });
    const fl = of('open'); expect(fl).toHaveLength(1);
    expect(fl[0]!.severity).toBe('medium'); expect(fl[0]!.explanation).toMatch(/nobody appears to be home/);
    expect(t.ha.states.get('cover.bedroom_blinds')!.state).toBe('open');
  });
});

describe('lights on in empty rooms', () => {
  it('flags a lit room that sensors say has been empty past the threshold', () => {
    set('binary_sensor.kitchen_occupancy', 'off', { agoMin: 45 });
    const [f] = of('lights_on_empty'); wellFormed(f!);
    expect(f).toMatchObject({ id: 'lights_on_empty:kitchen', severity: 'low', room: 'Kitchen', title: 'Kitchen: 1 light on, room empty for 45 min', since: iso(45) });
    expect(ids(f!)).toEqual(['binary_sensor.kitchen_occupancy', 'light.kitchen_island']);
    expect(f!.next).toEqual({ say: expect.stringMatching(/Kitchen lights off/), tool: 'ha_control', args: { entity: ['light.kitchen_island'], action: 'turn_off' } });
  });
  it('stays quiet while the room is occupied, just emptied, or dark', () => {
    expect(of('lights_on_empty')).toEqual([]);
    set('binary_sensor.kitchen_occupancy', 'off', { agoMin: 10 });
    expect(of('lights_on_empty')).toEqual([]);
    set('binary_sensor.bedroom_occupancy', 'off', { agoMin: 300 }); // bedroom lamp is off
    expect(of('lights_on_empty')).toEqual([]);
  });
  it('uses the shorter night threshold and a higher severity in quiet hours', () => {
    at(NIGHT); set('binary_sensor.kitchen_occupancy', 'off', { agoMin: 8 });
    expect(of('lights_on_empty')[0]).toMatchObject({ severity: 'medium' }); expect(of('lights_on_empty')[0]!.explanation).toMatch(/middle of the night/);
  });
  it('raises the severity after an hour', () => {
    set('binary_sensor.living_room_occupancy', 'off', { agoMin: 130 });
    expect(of('lights_on_empty')[0]).toMatchObject({ id: 'lights_on_empty:living_room', severity: 'medium' });
  });
  it('does not count an outdoor light as left on', () => {
    set('binary_sensor.living_room_occupancy', 'off', { agoMin: 130 });
    set('light.reading_lamp_1', 'on', { agoMin: 300, attrs: { friendly_name: 'Porch Light' } });
    const [f] = of('lights_on_empty');
    expect(f!.title).toBe('Living Room: 1 light on, room empty for 2 h'); expect(ids(f!)).not.toContain('light.reading_lamp_1');
    set('light.reading_lamp_2', 'off', { agoMin: 5 });
    expect(of('lights_on_empty')).toEqual([]);
  });
});

describe('presence that stopped reporting', () => {
  const away = (agoMin: number) => { set('person.alex', 'not_home', { agoMin }); set('device_tracker.alex_phone', 'not_home', { agoMin }); };
  it('flags the contradiction, says which evidence is fresher, and names the likely cause', () => {
    away(4 * 1440); set('binary_sensor.living_room_occupancy', 'on', { agoMin: 20 });
    set('input_select.alex_location', 'Away', { agoMin: 4 * 1440 }); set('sensor.alex_phone_location_permission', 'Authorized when in use', { agoMin: 9000 });
    set('sensor.alex_presence', 'Away, but someone is in the house', { agoMin: 20 });
    const [f] = of('stale_presence'); wellFormed(f!);
    expect(f).toMatchObject({ id: 'stale_presence:person.alex', severity: 'high', title: 'Presence is stale: Alex shows Away, but Living Room Occupancy says someone is home', since: iso(4 * 1440) });
    expect(f!.explanation).toMatch(/person\.alex says Away, but that comes from Alex Phone \(device_tracker\.alex_phone\), which last reported .* \(4 days ago\)/);
    expect(f!.explanation).toMatch(/Living Room Occupancy has been on since .* \(20 min ago\), so the sensor is the fresher evidence: treat the house as occupied/);
    expect(f!.explanation).toMatch(/input_select\.alex_location repeats the stale value\. The house's own sensor\.alex_presence already reads "Away, but someone is in the house"\./);
    expect(f!.explanation).toMatch(/Likely cause: sensor\.alex_phone_location_permission is "Authorized when in use"/);
    expect(ids(f!)).toEqual(expect.arrayContaining(['person.alex', 'device_tracker.alex_phone', 'binary_sensor.living_room_occupancy', 'input_select.alex_location', 'sensor.alex_phone_location_permission']));
    expect(f!.evidence.find((e) => e.entity_id === 'binary_sensor.living_room_occupancy')!.note).toMatch(/fresher/);
    expect(f!.next.tool).toBe('ha_get_state'); expect(f!.next.say).toMatch(/set Location to "Always"/);
    expect(all().flags[0]!.id).toBe('stale_presence:person.alex'); // it outranks everything else
  });
  it('is only a low note when the tracker is fresh (a guest, a pet, a phone left elsewhere)', () => {
    away(10);
    const [f] = of('stale_presence');
    expect(f).toMatchObject({ severity: 'low', title: 'Someone is home while Alex is marked Away' }); expect(f!.explanation).toMatch(/tracker looks healthy/);
  });
  it('notes a tracker that has been silent for days even when nothing contradicts it', () => {
    away(4 * 1440); for (const s of ['kitchen', 'living_room']) set(`binary_sensor.${s}_occupancy`, 'off', { agoMin: 3000 });
    const [f] = of('stale_presence');
    expect(f).toMatchObject({ severity: 'low', title: "Alex's location has not updated for 4 days" });
  });
  it('stays quiet when the person is home, or away with a fresh tracker and an empty house', () => {
    expect(of('stale_presence')).toEqual([]);
    away(60); for (const s of ['kitchen', 'living_room']) set(`binary_sensor.${s}_occupancy`, 'off', { agoMin: 50 });
    expect(of('stale_presence')).toEqual([]);
  });
});

describe('batteries, humidity, stuck sensors', () => {
  it('flags a low battery, rates a nearly dead one higher, and ignores a healthy one', () => {
    expect(of('low_battery')).toEqual([]);
    set('sensor.hall_switch_battery', '15');
    const [f] = of('low_battery'); wellFormed(f!);
    expect(f).toMatchObject({ severity: 'low', title: '1 battery low: Hall Switch 15%' }); expect(f!.next.say).toMatch(/Replace the battery: Hall Switch 15%/);
    set('sensor.hall_switch_battery', '3');
    expect(of('low_battery')[0]).toMatchObject({ severity: 'medium' }); expect(of('low_battery')[0]!.explanation).toMatch(/about to die/);
  });
  it('honours battery_low_pct from intel.json', () => {
    set('sensor.hall_switch_battery', '15'); writeFileSync(cfgFile, JSON.stringify({ battery_low_pct: 10 }));
    expect(of('low_battery')).toEqual([]);
  });
  it('flags high humidity and stays quiet at a normal reading', () => {
    expect(of('humidity')).toEqual([]);
    set('sensor.laundry_humidity', '70');
    expect(of('humidity')[0]).toMatchObject({ severity: 'low', title: 'High humidity: Laundry 70%' }); wellFormed(of('humidity')[0]!);
    set('sensor.laundry_humidity', '80');
    expect(of('humidity')[0]!.severity).toBe('medium');
  });
  it('flags a sensor that stopped reporting and a motion sensor stuck on, not one that is merely steady', () => {
    set('sensor.kitchen_temperature', '70.5', { agoMin: 3000, reportedAgoMin: 5 }); // same value for two days, still reporting
    set('binary_sensor.hall_motion', 'on', { agoMin: 30 });
    expect(of('stuck_sensor')).toEqual([]);
    set('sensor.kitchen_temperature', '70.5', { agoMin: 1800 }); set('binary_sensor.hall_motion', 'on', { agoMin: 7 * 60 });
    const [f] = of('stuck_sensor'); wellFormed(f!);
    expect(ids(f!)).toEqual(['sensor.kitchen_temperature', 'binary_sensor.hall_motion']);
    expect(f!.evidence[0]!.note).toBe('no report for 30 h'); expect(f!.evidence[1]!.note).toBe('"on" for 7 h');
  });
});

describe('updates, automations, climate', () => {
  it('flags pending updates with versions, not skipped ones', () => {
    const v = { installed_version: '2026.11.3', latest_version: '2026.12.0' };
    set('update.example_core_update', 'on', { attrs: { ...v, skipped_version: '2026.12.0' } });
    expect(of('updates')).toEqual([]);
    set('update.example_core_update', 'on', { attrs: { ...v, skipped_version: null } });
    const [f] = of('updates'); wellFormed(f!);
    expect(f!.title).toBe('1 update pending, including Home Assistant Core 2026.11.3 → 2026.12.0'); expect(f!.severity).toBe('low');
  });
  it('lists disabled, never-triggered and long-idle automations, and nothing for a healthy set', () => {
    expect(of('automations')).toEqual([]);
    set('automation.person_alert', 'off', { agoMin: 600 });
    expect(of('automations')[0]!.title).toBe('Automations worth a look: 1 disabled');
    set('automation.person_alert', 'on', { agoMin: 5 * 1440 });
    set('automation.porch_light_at_dusk', 'on', { agoMin: 9000, attrs: { last_triggered: new Date(now - 70 * 1440 * MIN).toISOString() } });
    const [f] = of('automations'); wellFormed(f!);
    expect(f!.title).toBe('Automations worth a look: 1 enabled but never triggered, 1 not triggered in 60+ days');
    expect(f!.evidence.map((e) => e.note)).toEqual(['enabled, never triggered', expect.stringMatching(/^enabled, last ran /)]);
    expect(f!.next.tool).toBe('ha_list_automations');
  });
  it('flags a thermostat far from its setpoint, higher when the system is not even running', () => {
    set('climate.hallway', 'heat', { attrs: { temperature: 68, current_temperature: 66, hvac_action: 'heating' } });
    expect(of('climate_gap')).toEqual([]);
    set('climate.hallway', 'heat', { attrs: { temperature: 68, current_temperature: 64, hvac_action: 'heating' } });
    const [f] = of('climate_gap'); wellFormed(f!);
    expect(f).toMatchObject({ severity: 'medium', title: 'Hallway: 64° inside, set to 68°' }); expect(f!.explanation).toMatch(/4° colder than the heat setpoint/);
    set('climate.hallway', 'heat', { attrs: { temperature: 68, current_temperature: 64, hvac_action: 'idle' } });
    expect(of('climate_gap')[0]!.severity).toBe('high');
    set('climate.hallway', 'off', { attrs: { temperature: 68, current_temperature: 60 } });
    expect(of('climate_gap')).toEqual([]);
  });
});

describe('ranking, filters and configuration', () => {
  function messy() {
    set('person.alex', 'not_home', { agoMin: 4 * 1440 }); set('device_tracker.alex_phone', 'not_home', { agoMin: 4 * 1440 });
    set('cover.garage_door', 'open', { agoMin: 120 }); set('camera.porch', 'unavailable', { agoMin: 90 });
    set('binary_sensor.bedroom_occupancy', 'off', { agoMin: 45 }); set('light.bedside', 'on', { agoMin: 200 });
    set('binary_sensor.kitchen_window', 'on', { agoMin: 30 });
    set('sensor.hall_switch_battery', '15'); set('sensor.laundry_humidity', '70');
    set('update.example_core_update', 'on', { attrs: { latest_version: '2026.12.0' } }); set('automation.person_alert', 'off', { agoMin: 600 });
  }
  it('ranks the most serious first and counts by severity and kind', () => {
    messy();
    const rep = all();
    expect(rep.flags.map((f) => f.kind)).toEqual(['stale_presence', 'open', 'offline', 'open', 'lights_on_empty', 'low_battery', 'humidity', 'updates', 'automations']);
    expect(rep.flags.map((f) => f.score)).toEqual([...rep.flags.map((f) => f.score)].sort((a, b) => b - a));
    expect(rep.by_severity).toEqual({ high: 2, medium: 1, low: 6 }); expect(rep.by_kind.open).toBe(2); expect(rep.total).toBe(9);
    for (const f of rep.flags) wellFormed(f);
    expect(new Set(rep.flags.map((f) => f.id)).size).toBe(rep.total);
  });
  it('filters by kind, severity and room', () => {
    messy();
    expect(all({ kinds: ['low_battery', 'updates'] }).flags.map((f) => f.kind)).toEqual(['low_battery', 'updates']);
    expect(all({ min_severity: 'medium' }).flags.map((f) => f.severity)).toEqual(['high', 'high', 'medium']);
    expect(all({ room: 'Kitchen' }).flags.map((f) => f.id)).toEqual(['open:binary_sensor.kitchen_window']);
    expect(all({ room: 'Bedroom' }).flags.map((f) => f.id)).toEqual(['lights_on_empty:bedroom']);
  });
  it('spells out the top few and counts the rest, each with its next tool call', () => {
    messy();
    const text = anomalyText(all(), 3);
    expect(text).toMatch(/^9 things worth attention \(2 high, 1 medium, 6 low\)\./);
    expect(text.match(/\n\d\. \[/g)).toHaveLength(3); expect(text).toMatch(/\+ 6 lower-ranked: /);
    expect(text).toMatch(/Next: Close Garage Door \(garage doors and gates need the person's clear yes\)\. → ha_cover \{"entity":"cover\.garage_door","action":"close"\}/);
  });
  it('drops ignored kinds and ignored entities named in intel.json, and survives a broken file', () => {
    messy();
    writeFileSync(cfgFile, JSON.stringify({ ignore_kinds: ['updates', 'automations'], ignore_entities: ['sensor.*_battery', 'cover.garage_door'], humidity_high_pct: 75, max_flags: 2 }));
    const rep = all();
    expect(rep.flags.map((f) => f.kind)).toEqual(['stale_presence', 'offline', 'open', 'lights_on_empty']);
    expect(takeSnap(t.home).cfg.max_flags).toBe(2);
    writeFileSync(cfgFile, '{ not json');
    expect(all().total).toBe(9);
    writeFileSync(cfgFile, JSON.stringify({ battery_low_pct: 'ten', open_minutes: -5, quiet_hours: [1, 2, 3] })); // wrong types are ignored, not trusted
    expect(takeSnap(t.home).cfg).toMatchObject({ battery_low_pct: 20, open_minutes: 10, quiet_hours: [0, 6] });
  });
  it('covers every kind it advertises', () => {
    expect([...KINDS].sort()).toEqual(['automations', 'climate_gap', 'humidity', 'lights_on_empty', 'low_battery', 'offline', 'open', 'stale_presence', 'stuck_sensor', 'unresponsive', 'updates']);
  });
});
