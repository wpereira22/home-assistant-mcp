import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setup } from './helpers.js';
import { describe as describeState } from '../src/home.js';

let t: Awaited<ReturnType<typeof setup>>;
beforeAll(async () => { t = await setup(); });
afterAll(async () => { await t.teardown(); });

describe('live cache', () => {
  it('loads states and registries from the websocket', () => {
    expect(t.ha.haVersion).toBe('2026.11.3');
    expect(t.ha.states.size).toBeGreaterThan(40);
    expect(t.ha.areas.get('kitchen')?.name).toBe('Kitchen');
    expect(t.home.view('light.kitchen_island')?.area).toBe('Kitchen');
    expect(t.home.view('light.kitchen_island')?.floor).toBe('Ground Floor');
    expect(t.home.view('light.kitchen_island')?.device).toBe('Island Lamp');
  });
  it('follows state_changed events', async () => {
    t.mock.setState('switch.coffee_maker', 'on');
    await new Promise((r) => setTimeout(r, 50));
    expect(t.ha.states.get('switch.coffee_maker')?.state).toBe('on');
    t.mock.setState('switch.coffee_maker', 'off');
    await new Promise((r) => setTimeout(r, 50));
  });
});

describe('name resolution', () => {
  const ids = (r: any) => (r.ok ? r.entities.map((e: any) => e.entity_id) : r);
  it('accepts an exact entity id', () => { expect(ids(t.home.resolveOne('light.bedside'))).toEqual(['light.bedside']); });
  it('matches a friendly name regardless of case and punctuation', () => { expect(ids(t.home.resolveOne('bedside-LAMP'))).toEqual(['light.bedside']); });
  it('matches a registry alias', () => { expect(ids(t.home.resolveOne('island lamp'))).toEqual(['light.kitchen_island']); });
  it('tolerates typos', () => { expect(ids(t.home.resolveOne('cofee maker'))).toEqual(['switch.coffee_maker']); });
  it('reads "<area> lights" as the room group when one exists', () => { expect(ids(t.home.resolveOne('kitchen lights'))).toEqual(['light.kitchen']); });
  it('reads "<area> lights" as every light in the area otherwise', () => { expect(ids(t.home.resolveOne('living room lights')).sort()).toEqual(['light.reading_lamp_1', 'light.reading_lamp_2']); });
  it('understands an area alias', () => { expect(ids(t.home.resolveOne('lounge lights')).sort()).toEqual(['light.reading_lamp_1', 'light.reading_lamp_2']); });
  it('uses the caller domain order to split same-named entities', () => {
    expect(ids(t.home.resolveOne('Living Room', { domains: ['media_player'] }))).toEqual(['media_player.living_room_speaker']);
    expect(ids(t.home.resolveOne('kitchen', { domains: ['light', 'switch'] }))).toEqual(['light.kitchen']);
  });
  it('refuses to guess between close matches and lists candidates', () => {
    const r = t.home.resolveOne('reading lamp');
    expect(r.ok).toBe(false);
    if (!r.ok) { expect(r.reason).toBe('ambiguous'); expect(r.candidates.map((c) => c.entity_id).sort()).toEqual(['light.reading_lamp_1', 'light.reading_lamp_2']); }
  });
  it('reports not found', () => { const r = t.home.resolveOne('zzzz qqqq xylophone'); expect(r.ok).toBe(false); if (!r.ok) expect(r.reason).toBe('not_found'); });
  it('resolves an area + domain target', () => {
    const r = t.home.resolveTarget({ area: 'Kitchn', domain: 'light' });
    expect(r.ok && r.entities.map((e) => e.entity_id).sort()).toEqual(['light.kitchen', 'light.kitchen_cupboards', 'light.kitchen_island']);
  });
  it('resolves a floor target', () => {
    const r = t.home.resolveTarget({ floor: 'upstairs', domain: 'light' });
    expect(r.ok && r.entities.map((e) => e.entity_id)).toEqual(['light.bedside']);
  });
  it('search ranks area phrases and filters', () => {
    expect(t.home.search('kitchen lights', { limit: 5 }).map((c) => c.entity_id)).toContain('light.kitchen_island');
    expect(t.home.search('', { domain: 'lock' }).map((c) => c.entity_id)).toEqual(['lock.front_door']);
  });
});

describe('state descriptions', () => {
  it('describes lights, climate and media compactly', () => {
    expect(describeState(t.home.view('light.kitchen_island')!)).toBe('on 50% 2900K');
    expect(describeState(t.home.view('climate.hallway')!)).toBe('heat set 68° now 67°');
    expect(describeState(t.home.view('media_player.living_room_speaker')!)).toContain('vol 30%');
    expect(describeState(t.home.view('sensor.kitchen_temperature')!)).toBe('70.5 °F');
  });
});
