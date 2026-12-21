// Briefings against the mock: the whole home and one room, the morning and evening flavours, and the length bound.
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { setup } from './helpers.js';
import { AFTERNOON, MIN, freeze, intelHouse, live, put, settle, thaw } from './intel-fixtures.js';
import { TEXT_BUDGET, autoFlavour, homeBrief, roomBrief } from '../src/intel/brief.js';
import { setIntelConfigFile } from '../src/intel/config.js';
import { clock, findRoom, takeSnap } from '../src/intel/util.js';

const MORNING = Date.parse('2026-12-10T13:00:00Z'), EVENING = Date.parse('2026-12-11T02:00:00Z'); // 8:00 AM and 9:00 PM Thursday, New York
let t: Awaited<ReturnType<typeof setup>>; let quiet: Map<string, any>; let now = AFTERNOON;
beforeAll(async () => {
  t = await setup((mock) => {
    intelHouse(mock);
    put(mock, 'todo.tasks', '2', { friendly_name: 'Tasks' });
    put(mock, 'weather.home', 'partlycloudy', { friendly_name: 'Home', temperature: 40, temperature_unit: '°F' });
    put(mock, 'calendar.personal', 'off', { friendly_name: 'Personal', message: 'Dentist', start_time: '2026-12-10 14:30:00' });
  });
  setIntelConfigFile(join(t.dir, 'intel.json'));
  quiet = freeze(t.ha); at(AFTERNOON);
});
afterEach(() => at(AFTERNOON));
afterAll(async () => { clock.now = () => Date.now(); await t.teardown(); });
function at(base: number) { now = base; thaw(t.ha, quiet); settle(t.ha, base); clock.now = () => base; }
const set = (id: string, state: string, o: { agoMin?: number; attrs?: Record<string, any> } = {}) => live(t.ha, id, state, { ...o, base: now });
const brief = (flavour?: 'now' | 'morning' | 'evening', deps = {}) => homeBrief(takeSnap(t.home), deps, flavour);
const room = (name: string, deps = {}) => { const s = takeSnap(t.home); return roomBrief(s, findRoom(s, name)!, deps); };
/** Whole sentences, no template leftovers. */
function readsWell(text: string) {
  expect(text.length).toBeGreaterThan(60); expect(text.length).toBeLessThanOrEqual(TEXT_BUDGET);
  expect(text).not.toMatch(/undefined|null|NaN|\[object|  |\.\.|,\.| \./);
  expect(text.trim()).toMatch(/[.)]$/);
}
function messy() {
  set('person.alex', 'not_home', { agoMin: 4 * 1440 }); set('device_tracker.alex_phone', 'not_home', { agoMin: 4 * 1440 });
  set('cover.garage_door', 'open', { agoMin: 120 }); set('camera.porch', 'unavailable', { agoMin: 90 });
  set('binary_sensor.bedroom_occupancy', 'off', { agoMin: 45 }); set('light.bedside', 'on', { agoMin: 200 });
  set('binary_sensor.kitchen_window', 'on', { agoMin: 30 }); set('sensor.hall_switch_battery', '3'); set('sensor.laundry_humidity', '82');
  set('climate.hallway', 'heat', { attrs: { temperature: 68, current_temperature: 61, hvac_action: 'idle' } });
  set('update.example_core_update', 'on', { attrs: { latest_version: '2026.12.0' } }); set('automation.person_alert', 'off', { agoMin: 600 });
  set('switch.coffee_maker', 'on', { agoMin: 300 });
}

describe('house briefing', () => {
  it('says who is home, what is on, comfort and that nothing is wrong, in a few plain sentences', () => {
    const b = brief('now'); readsWell(b.text);
    expect(b.text).toBe('Thursday 3:00 PM. Alex is home. Occupied: Kitchen and Living Room. 2 lights are on (Kitchen 1 and Living Room 1). Inside it is 67° with the heat set to 68°; outside 40° and partly cloudy. Nothing looks out of place. Playing: Living Room (Some Show).');
    expect(b.data).toMatchObject({ scope: 'home', flavour: 'now', part_of_day: 'afternoon', someone_home: true, occupied_rooms: ['Kitchen', 'Living Room'], lights: { on: 2, in_empty_rooms: [] }, anomalies: { total: 0 }, needs_doing: [] });
    expect((b.data.people as any[])[0]).toMatchObject({ entity_id: 'person.alex', state: 'home', trusted: true });
    expect(b.card).toMatchObject({ kind: 'overview', title: 'House status', tone: 'ok', subtitle: '2 lights on · all clear' });
  });
  it('picks the flavour from the local time', () => {
    expect(autoFlavour(takeSnap(t.home))).toBe('now');
    at(MORNING); expect(autoFlavour(takeSnap(t.home))).toBe('morning'); expect(brief().data.flavour).toBe('morning');
    at(EVENING); expect(autoFlavour(takeSnap(t.home))).toBe('evening');
  });
  it('adds overnight leftovers, the to-do list and the calendar in the morning', () => {
    at(MORNING); set('light.reading_lamp_2', 'on', { agoMin: 14 * 60 });
    const b = brief('morning'); readsWell(b.text);
    expect(b.text).toMatch(/^Good morning\. Thursday 8:00 AM\. Alex is home\./);
    expect(b.text).toMatch(/1 light stayed on overnight\. 2 items on Tasks\. Next on the calendar: Dentist \(2026-12-10 14:30\)\./);
    expect(b.card.title).toBe('Good morning');
  });
  it('adds security status and the bedtime routine in the evening', () => {
    at(EVENING);
    const b = brief('evening'); readsWell(b.text);
    expect(b.text).toMatch(/^Good evening\. Thursday 9:00 PM\./);
    expect(b.text).toMatch(/Security: Front Door locked, Garage Door closed and Home Alarm disarmed\. For bed, the house has its own routine \(script\.good_night\); ask for a bedtime plan with ha_plan\./);
  });
  it('leads with the fresher evidence when presence is stale, and lists what needs doing', () => {
    messy();
    const b = brief('now'); readsWell(b.text);
    expect(b.text).toMatch(/Someone is home: (Kitchen|Living Room) Occupancy has been on since .*, even though Alex's phone still says away \(it last reported Dec 6, 3:00 PM\)\./);
    expect(b.text).toMatch(/3 lights are on \(.*\), including Bedroom where nobody is\./);
    expect(b.text).toMatch(/Worth knowing: Garage Door has been open for 2 h; Hallway: 61° inside, set to 68°; .*\(\d+ more in ha_anomalies\.\)/);
    expect(b.text).toMatch(/Probably needs doing: Turn off the lights in Bedroom, where nobody is; Open the Home Assistant app on the phone so it reports again; Close Garage Door \(garage doors and gates need the person's clear yes\)\./);
    expect(b.text.match(/Bedroom/g)).toHaveLength(3); // counted, called empty, and to be switched off: not also repeated under "Worth knowing"
    expect(b.text).toMatch(/Also on: Coffee Maker\./);
    expect((b.data.people as any[])[0].trusted).toBe(false);
    expect(b.data).toMatchObject({ someone_home: true, lights: { in_empty_rooms: ['Bedroom'] } }); expect((b.data.anomalies as any).top[0].kind).toBe('stale_presence');
    expect(b.card.tone).toBe('danger');
  });
  it('stays inside the length budget however much is going on, dropping the least important sentences first', () => {
    messy();
    for (const id of ['light.kitchen', 'light.kitchen_cupboards', 'light.reading_lamp_1']) set(id, 'on', { agoMin: 30 });
    set('media_player.living_room_speaker', 'playing', { attrs: { media_title: 'A Very Long Programme Title That Goes On And On And On For Much Too Long To Read Aloud' } });
    set('media_player.den_speaker', 'playing', { attrs: { media_title: 'Another Extremely Long Track Name (Remastered Deluxe Anniversary Edition, Live)' } });
    for (const f of ['now', 'morning', 'evening'] as const) {
      const b = brief(f); readsWell(b.text);
      expect(b.text).toMatch(/Someone is home/); expect(b.text).toMatch(/lights are on/); expect(b.text).toMatch(/Worth knowing/); // the important parts survive
    }
  });
  it('says nobody is home when that is what everything shows', () => {
    set('person.alex', 'not_home', { agoMin: 60 }); set('device_tracker.alex_phone', 'not_home', { agoMin: 60 });
    for (const s of ['kitchen', 'living_room']) set(`binary_sensor.${s}_occupancy`, 'off', { agoMin: 50 });
    const b = brief('now'); readsWell(b.text);
    expect(b.text).toMatch(/Nobody is home \(Alex away\)\./); expect(b.data.someone_home).toBe(false);
  });
});

describe('room briefing', () => {
  it('describes an occupied room: presence, lights with brightness, temperature', () => {
    const b = room('Kitchen'); readsWell(b.text);
    expect(b.text).toMatch(/^Kitchen, 3:00 PM\. Someone is here \(since \d+:\d\d (AM|PM)\)\. 1 of 3 lights is on: Kitchen Island 50%\. 70\.5°F\.$/);
    expect(b.data).toMatchObject({ scope: 'room', room: { id: 'kitchen', name: 'Kitchen' }, occupancy: { known: true, occupied: true, sensors: ['binary_sensor.kitchen_occupancy'] }, lights: { total: 3, on: [{ entity_id: 'light.kitchen_island', brightness_pct: 50 }] }, temperature: 70.5, anomalies: [] });
    expect(b.card).toMatchObject({ kind: 'overview', title: 'Kitchen', subtitle: '1/3 lights · occupied' });
  });
  it('says how long a room has been empty and flags the light left on there', () => {
    set('binary_sensor.kitchen_occupancy', 'off', { agoMin: 45 });
    const b = room('kitchen'); readsWell(b.text);
    expect(b.text).toMatch(/Empty for 45 min \(since 2:15 PM\)\./); expect(b.text).toMatch(/Worth knowing: Kitchen: 1 light on, room empty for 45 min\./);
    expect((b.data.anomalies as any[])[0]).toMatchObject({ kind: 'lights_on_empty', next: { tool: 'ha_control' } });
  });
  it('lists what is playing and the scenes the room has', () => {
    const b = room('lounge'); readsWell(b.text); // an alias of Living Room
    expect(b.text).toMatch(/Playing: Living Room \(Some Show\)\./); expect(b.text).toMatch(/Scenes for this room: Relax and Concentrate \(ha_run\)\./);
  });
  it('admits it when a room has no presence sensor', () => {
    const b = room('Garage'); readsWell(b.text);
    expect(b.text).toMatch(/No presence sensor here, so I cannot tell whether anyone is in it\./); expect(b.data.occupancy).toMatchObject({ known: false, occupied: null });
  });
});
