// Suggestions from history against the mock's logbook: habits come with their evidence, what an automation did is not
// a habit, arrive and leave routines need arrivals and departures, and thin, empty or unreachable history degrades to
// a plain "not enough data" instead of an error. The logbook read is bounded and cached.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setup } from './helpers.js';
import { AFTERNOON, DAY, MIN, freeze, intelHouse, settle, thaw } from './intel-fixtures.js';
import { setIntelConfigFile } from '../src/intel/config.js';
import { historyCandidates, loadHistory, mine, suggestText, type SuggestReport } from '../src/intel/patterns.js';
import { buildPlan } from '../src/intel/plans.js';
import { clock, takeSnap } from '../src/intel/util.js';

let t: Awaited<ReturnType<typeof setup>>; let quiet: Map<string, any>; let cfgFile = ''; let rest: any; let urls: string[] = [];
beforeAll(async () => {
  t = await setup(intelHouse);
  cfgFile = join(t.dir, 'intel.json'); setIntelConfigFile(cfgFile);
  quiet = freeze(t.ha); settle(t.ha, AFTERNOON); quiet = freeze(t.ha);
  rest = t.ha.rest.bind(t.ha);
});
beforeEach(() => {
  clock.now = () => AFTERNOON; thaw(t.ha, quiet); rmSync(cfgFile, { force: true }); t.mock.logbook = []; urls = [];
  t.ha.rest = (async (m: string, p: string, ...a: any[]) => { urls.push(p); return rest(m, p, ...a); }) as any; // count the reads
  t.mock.calls.length = 0; writeFileSync(t.auditFile, '');
});
afterAll(async () => { clock.now = () => Date.now(); t.ha.rest = rest; await t.teardown(); });

/** A logbook row at a local (New York, UTC-5) clock time, `daysAgo` days before the pinned Thursday. */
const MIDNIGHT = Date.parse('2026-12-10T05:00:00Z');
const row = (daysAgo: number, hhmm: string, entity_id: string, state: string, extra: Record<string, any> = {}) => {
  const [h, m] = hhmm.split(':').map(Number) as [number, number];
  return { when: new Date(MIDNIGHT - daysAgo * DAY + (h * 60 + m) * MIN).toISOString(), entity_id, state, name: entity_id, ...extra };
};
const AUTO = { context_event_type: 'automation_triggered', context_domain: 'automation', context_entity_id: 'automation.porch_light_at_dusk' };
/** Six days of a lived-in house. */
function livedIn() {
  const rows: any[] = [];
  const bedOn = ['22:25', '22:31', '22:40', '22:28', '22:35'], bedOff = ['06:10', '07:40', '09:05', '11:20', '13:15'];
  [1, 2, 3, 4, 5].forEach((d, i) => { rows.push(row(d, bedOn[i]!, 'light.bedside', 'on'), row(d - 1, bedOff[i]!, 'light.bedside', 'off')); }); // by hand, about 10:30 PM, five nights
  for (let d = 1; d <= 6; d++) rows.push(row(d, '18:00', 'light.reading_lamp_1', 'on', AUTO), row(d, '23:00', 'light.reading_lamp_1', 'off', AUTO)); // an automation's doing: not a habit
  const coffee = ['06:00', '09:30', '13:00', '16:40'];
  [2, 3, 4, 5].forEach((d, i) => { // coffee maker and cupboard lights, always within a minute of each other, at no fixed time
    rows.push(row(d, coffee[i]!, 'switch.coffee_maker', 'on'), { ...row(d, coffee[i]!, 'light.kitchen_cupboards', 'on'), when: new Date(Date.parse(row(d, coffee[i]!, 'x', 'on').when) + 20_000).toISOString() });
    rows.push(row(d, '21:00', 'switch.coffee_maker', 'off', AUTO), row(d, '21:00', 'light.kitchen_cupboards', 'off', AUTO));
  });
  const leave = ['07:00', '08:40', '10:30'], back = ['15:10', '17:55', '20:30'];
  [1, 3, 5].forEach((d, i) => {
    const [lh, lm] = leave[i]!.split(':').map(Number) as [number, number], [bh, bm] = back[i]!.split(':').map(Number) as [number, number];
    const hm = (h: number, m: number) => `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
    rows.push(row(d, hm(lh, lm - 5 < 0 ? 0 : lm - 5), 'light.kitchen_island', 'off'), row(d, leave[i]!, 'person.alex', 'not_home'));   // island off, then out the door
    rows.push(row(d, back[i]!, 'person.alex', 'home'), row(d, hm(bh, bm + 4), 'scene.relax_living_room', '2026-12-01T00:00:00+00:00'), row(d, hm(bh, bm + 30 > 59 ? 59 : bm + 30), 'light.kitchen_island', 'on')); // home, relax scene within minutes
  });
  t.mock.logbook = rows.sort((a, b) => a.when.localeCompare(b.when));
}
const suggest = async (days?: number): Promise<SuggestReport> => { const snap = takeSnap(t.home); return mine(snap, await loadHistory(snap, days, true)); };

describe('patterns with evidence', () => {
  it('finds the nightly habit, the pair that is always switched together, and the arrive and leave routines', async () => {
    livedIn();
    const rep = await suggest();
    expect(rep.suggestions.map((s) => s.kind).sort()).toEqual(['arrive', 'leave', 'time_habit', 'together']);
    expect(rep.quality).toMatchObject({ days_requested: 7, days_with_data: 7, arrivals: 3, leaves: 3, cached: false, note: null });

    const habit = rep.suggestions.find((s) => s.kind === 'time_habit')!;
    expect(habit.title).toBe('Around 10:31 PM you turn on Bedside Lamp');
    expect(habit).toMatchObject({ at_minute: 22 * 60 + 31, confidence: 'medium', entities: [{ entity_id: 'light.bedside', name: 'Bedside Lamp', action: 'turn_on' }], try_with: { tool: 'ha_plan', args: { steps: [{ entity: 'light.bedside', action: 'turn_on' }] } } });
    expect(habit.evidence).toMatchObject({ occurrences: 5, of: 7, unit: 'days' }); expect(habit.evidence.days).toHaveLength(5);
    expect(habit.evidence.times).toEqual(['2026-12-05 10:35 PM', '2026-12-06 10:28 PM', '2026-12-07 10:40 PM', '2026-12-08 10:31 PM', '2026-12-09 10:25 PM']);
    expect(habit.why).toMatch(/Done by hand on 5 of the last 7 days with history, always within 45 minutes of 10:31 PM/);

    const pair = rep.suggestions.find((s) => s.kind === 'together')!;
    expect(pair.entities.map((e) => `${e.entity_id} ${e.action}`).sort()).toEqual(['light.kitchen_cupboards turn_on', 'switch.coffee_maker turn_on']);
    expect(pair.evidence).toMatchObject({ occurrences: 4, unit: 'gestures' }); expect(pair.why).toMatch(/switched on within 90 seconds of each other 4 times/); expect(pair.confidence).toBe('medium');

    const arrive = rep.suggestions.find((s) => s.kind === 'arrive')!;
    expect(arrive.title).toBe('After arriving you usually activate Living Room Relax');
    expect(arrive.evidence).toMatchObject({ occurrences: 3, of: 3, unit: 'arrivals' }); expect(arrive.evidence.times).toHaveLength(3); expect(arrive.evidence.detail).toBe('scene.relax_living_room → activated: 3/3');
    expect(arrive.try_with.args.steps).toEqual([{ entity: 'scene.relax_living_room', action: 'activate' }]); expect(arrive.confidence).toBe('medium');

    const leave = rep.suggestions.find((s) => s.kind === 'leave')!;
    expect(leave.title).toBe('Before leaving you usually turn off Kitchen Island'); expect(leave.evidence).toMatchObject({ occurrences: 3, of: 3, unit: 'departures' });

    // what an automation did never shows up as a habit of the person
    expect(JSON.stringify(rep.suggestions)).not.toMatch(/reading_lamp_1/);
    for (const s of rep.suggestions) { expect(s.why.length).toBeGreaterThan(30); expect(s.evidence.occurrences).toBeGreaterThanOrEqual(3); expect(s.make_permanent).toMatch(/ha_automation_ideas|scene/); }

    const text = suggestText(rep);
    expect(text).toMatch(/^4 suggestions from 7 days of history \(\d+ manual changes, 3 arrivals\)\./); expect(text).toMatch(/Evidence: 5 of 7 days \(2026-12-05 10:35 PM, /);
    expect(text).toMatch(/Try it once: ha_plan \{"steps":\[\{"entity":"light\.bedside","action":"turn_on"\}\]\}/); expect(text).toMatch(/Nothing here changes anything\./);
  });
  it('each "try it once" is a valid preview, and looking at history changes nothing', async () => {
    livedIn();
    const rep = await suggest();
    for (const s of rep.suggestions) {
      const r = buildPlan(takeSnap(t.home), {}, s.try_with.args);
      expect(r.ok).toBe(true); if (r.ok) expect(r.plan.skipped.filter((k) => !/already/.test(k.why))).toEqual([]);
    }
    expect(t.mock.calls).toEqual([]);
  });
  it('needs a pattern on enough days: two evenings are not a habit', async () => {
    t.mock.logbook = [row(1, '22:30', 'light.bedside', 'on'), row(1, '23:30', 'light.bedside', 'off'), row(2, '22:35', 'light.bedside', 'on'), row(2, '23:40', 'light.bedside', 'off'), row(3, '12:00', 'switch.coffee_maker', 'on'), row(4, '09:00', 'switch.coffee_maker', 'off')];
    const rep = await suggest();
    expect(rep.suggestions).toEqual([]); expect(rep.quality.days_with_data).toBe(4);
    expect(rep.quality.note).toMatch(/no arrivals or departures were recorded in this range \(if presence tracking is stale, see ha_anomalies\)/);
  });
});

describe('thin, empty or unreachable history', () => {
  it('says there is no history instead of failing', async () => {
    const rep = await suggest();
    expect(rep.suggestions).toEqual([]); expect(rep.quality).toMatchObject({ events: 0, days_with_data: 0, note: 'no history for these entities in the last 7 days: the recorder may be new or exclude them' });
    expect(suggestText(rep)).toBe('No repeated manual patterns found: no history for these entities in the last 7 days: the recorder may be new or exclude them.');
  });
  it('says so when there is only a day of it', async () => {
    t.mock.logbook = [row(0, '08:00', 'light.bedside', 'on'), row(0, '08:30', 'light.bedside', 'off')];
    expect((await suggest()).quality.note).toBe('only 1 day of history so far; a habit needs 3. Try again in a few days');
  });
  it('survives a logbook that errors or cannot be reached, and tries again next time', async () => {
    const snap = takeSnap(t.home);
    t.ha.rest = (async () => ({ ok: false, status: 500, json: null, text: 'boom' })) as any;
    const a = await loadHistory(snap, 5, true);
    expect(a).toMatchObject({ events: [], cached: false }); expect(a.note).toMatch(/logbook did not answer \(HTTP 500\)/);
    expect(mine(snap, a).quality.note).toMatch(/HTTP 500/); expect(suggestText(mine(snap, a))).toMatch(/^No repeated manual patterns found: Home Assistant's logbook did not answer/);
    t.ha.rest = (async () => { throw new Error('socket hang up'); }) as any;
    expect((await loadHistory(snap, 5)).note).toBe('history is not reachable right now (socket hang up)');
    livedIn(); t.ha.rest = rest; // the failure was not cached: the next call reads again and finds the data
    expect((await loadHistory(snap, 5)).events.length).toBeGreaterThan(10);
  });
  it('ignores malformed rows', async () => {
    livedIn(); t.mock.logbook.push({ when: 'not a date', entity_id: 'light.bedside', state: 'on' }, { entity_id: 42 }, null, { when: new Date(AFTERNOON - DAY).toISOString(), entity_id: 'light.bedside', state: 'unavailable' }, { when: new Date(AFTERNOON - 30 * DAY).toISOString(), entity_id: 'light.bedside', state: 'on' });
    expect((await suggest()).suggestions).toHaveLength(4);
  });
});

describe('the logbook read is bounded and cached', () => {
  it('asks once for a bounded range and the candidate entities only, then answers from the cache until it expires', async () => {
    livedIn();
    const snap = takeSnap(t.home);
    const first = await loadHistory(snap, 6, true);
    expect(first.cached).toBe(false); expect(urls).toHaveLength(1);
    const u = new URL(`http://x${urls[0]}`);
    expect(decodeURIComponent(u.pathname)).toBe(`/api/logbook/${new Date(AFTERNOON - 6 * DAY).toISOString()}`); expect(u.searchParams.get('end_time')).toBe(new Date(AFTERNOON).toISOString());
    const asked = u.searchParams.get('entity')!.split(',');
    expect(asked).toEqual(historyCandidates(snap)); expect(asked[0]).toBe('person.alex'); expect(asked).toContain('light.bedside'); expect(asked.some((id) => /^(sensor|binary_sensor\.kitchen|camera|lock|light\.strip_segment)/.test(id))).toBe(false);
    const again = await loadHistory(snap, 6);
    expect(again.cached).toBe(true); expect(again.events).toEqual(first.events); expect(urls).toHaveLength(1);
    await Promise.all([loadHistory(snap, 6), loadHistory(snap, 6)]); expect(urls).toHaveLength(1);
    clock.now = () => AFTERNOON + 31 * MIN; // past the 30 minute TTL
    expect((await loadHistory(snap, 6)).cached).toBe(false); expect(urls).toHaveLength(2);
  });
  it('clamps the range to 14 days and the entity list to history_max_entities', async () => {
    writeFileSync(cfgFile, JSON.stringify({ history_max_entities: 5 }));
    const snap = takeSnap(t.home);
    const load = await loadHistory(snap, 99, true);
    expect(load.days).toBe(14); expect(load.entities).toBe(5);
    const u = new URL(`http://x${urls.at(-1)}`);
    expect(decodeURIComponent(u.pathname)).toBe(`/api/logbook/${new Date(AFTERNOON - 14 * DAY).toISOString()}`); expect(u.searchParams.get('entity')!.split(',')).toHaveLength(5);
  });
  it('shares one read between callers that ask at the same moment', async () => {
    livedIn();
    const snap = takeSnap(t.home);
    const [a, b] = await Promise.all([loadHistory(snap, 3, true), loadHistory(snap, 3)]);
    expect(urls).toHaveLength(1); expect(a.events).toEqual(b.events);
  });
});
