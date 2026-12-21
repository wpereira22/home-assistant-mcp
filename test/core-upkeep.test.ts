// Messages (push and speech) and entity upkeep (rename, area, aliases). Both are built and tested against the mock only:
// nothing here talks to a real Home Assistant.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { harness } from './core-harness.js';

let h: Awaited<ReturnType<typeof harness>>;
const last = () => h.mock.calls.at(-1)!;
const audit = () => readFileSync(h.auditFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
const at = (hour: number) => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date(2026, 11, 6, hour, 0, 0)); };

beforeAll(async () => {
  h = await harness((m) => {
    m.addEntity('notify.alexs_iphone', 'unknown', { friendly_name: 'Alexs iPhone', supported_features: 1 });
    m.addEntity('notify.laptop', 'unknown', { friendly_name: 'Laptop', supported_features: 1 });
    m.addEntity('tts.elevenlabs', 'unavailable', { friendly_name: 'ElevenLabs' });
    m.addEntity('tts.example_engine', '2026-03-07T21:31:29+00:00', { friendly_name: 'Example TTS' });
    m.addEntity('media_player.kitchen_sonos', 'idle', { friendly_name: 'Kitchen Speaker', volume_level: 0.2 }, { area_id: 'kitchen' });
    m.addEntity('media_player.den_tv', 'unavailable', { friendly_name: 'Den TV' });
    m.addEntity('light.bulb_3', 'off', { friendly_name: 'Bulb 3' });
    m.addEntity('sensor.a', '1', { friendly_name: 'Loose sensor A' });
    m.addEntity('sensor.b', '2', { friendly_name: 'Loose sensor B' });
    m.addEntity('sensor.yaml_only', '3', { friendly_name: 'Yaml sensor' });
    m.entityReg = m.entityReg.filter((e) => e.entity_id !== 'sensor.yaml_only');
  });
});
afterAll(async () => { vi.useRealTimers(); await h.close(); });

describe('ha_notify', () => {
  it('pushes to one named device', async () => {
    at(14);
    const r = await h.call('ha_notify', { to: 'alexs iphone', title: 'Laundry', message: 'The dryer is done.' });
    expect(r.sc.status).toBe('done'); expect(last()).toMatchObject({ domain: 'notify', service: 'send_message', data: { message: 'The dryer is done.', title: 'Laundry' }, target: { entity_id: ['notify.alexs_iphone'] } });
    expect(r.text).toMatch(/Sent to Alexs iPhone/);
  });
  it('needs exactly one way to deliver, and a real target', async () => {
    const before = h.mock.calls.length;
    const none = await h.call('ha_notify', { message: 'hi' });
    expect(none.sc.error_code).toBe('invalid_argument'); expect(none.sc.valid_options).toEqual(expect.arrayContaining(['Alexs iPhone', 'Laptop']));
    expect((await h.call('ha_notify', { message: 'hi', to: 'laptop', speak_on: 'kitchen speaker' })).sc.error_code).toBe('invalid_argument');
    expect((await h.call('ha_notify', { message: 'hi', to: 'the fridge' })).isError).toBe(true);
    expect((await h.call('ha_notify', { message: 'hi', to: 'light.kitchen_island' })).sc.error_code).toBe('wrong_domain');
    expect((await h.call('ha_notify', { message: 'hi', speak_on: 'den tv' })).sc.error_code).toBe('entity_unavailable');
    expect(h.mock.calls.length).toBe(before);
  });
  it('speaks with the first engine that is up, without touching volume or grouping', async () => {
    at(14);
    const r = await h.call('ha_notify', { speak_on: 'kitchen speaker', message: 'Dinner is ready.' });
    expect(r.sc.status).toBe('done'); expect(r.sc.speaker).toBe('media_player.kitchen_sonos');
    expect(last()).toMatchObject({ domain: 'tts', service: 'speak', data: { media_player_entity_id: 'media_player.kitchen_sonos', message: 'Dinner is ready.' }, target: { entity_id: ['tts.example_engine'] } });
    expect(h.mock.calls.some((c) => ['volume_set', 'join', 'unjoin'].includes(c.service))).toBe(false);
  });
  it('at night speaking only previews; it runs after confirm with the token', async () => {
    at(23);
    const before = h.mock.calls.length;
    const r = await h.call('ha_notify', { speak_on: 'kitchen speaker', message: 'Anyone awake?' });
    expect(r.sc.status).toBe('needs_confirmation'); expect(r.text).toMatch(/it is night/); expect(r.card).toMatchObject({ kind: 'confirm' }); expect(h.mock.calls.length).toBe(before);
    const push = await h.call('ha_notify', { to: 'laptop', message: 'Quiet note' });
    expect(push.sc.status).toBe('done'); // a push is silent enough at night
    const yes = await h.call('ha_notify', { speak_on: 'kitchen speaker', message: 'Anyone awake?', confirm: true, confirm_token: r.sc.confirm_token });
    expect(yes.sc.status).toBe('done'); expect(last().service).toBe('speak');
    at(3);
    expect((await h.call('ha_notify', { speak_on: 'kitchen speaker', message: 'Still night' })).sc.status).toBe('needs_confirmation');
  });
});

describe('ha_registry_update', () => {
  it('previews first and changes nothing', async () => {
    const r = await h.call('ha_registry_update', { entity: 'light.bulb_3', name: 'Hallway Lamp', area: 'bedroom', add_aliases: ['hall light'] });
    expect(r.sc).toMatchObject({ status: 'needs_confirmation', ok: false, requires_confirmation: true, error_code: 'needs_confirmation' });
    expect(r.text).toMatch(/NOT CHANGED/); expect(r.text).toMatch(/name "Bulb 3" → "Hallway Lamp"; area none → Bedroom; aliases \[\] → \[hall light\]/);
    expect(r.card).toMatchObject({ kind: 'confirm', tone: 'warn' });
    expect(h.mock.entityReg.find((e) => e.entity_id === 'light.bulb_3')).toMatchObject({ name: null, area_id: null, aliases: [] });
    expect(audit().at(-1)).toMatchObject({ tool: 'ha_registry_update', result: 'preview', action: 'registry.update' });
  });
  it('a token for a different change is refused', async () => {
    const p = await h.call('ha_registry_update', { entity: 'light.bulb_3', area: 'bedroom' });
    const r = await h.call('ha_registry_update', { entity: 'light.bulb_3', area: 'kitchen', confirm: true, confirm_token: p.sc.confirm_token });
    expect(r.isError).toBe(true); expect(r.sc.error_code).toBe('confirm_token_invalid');
    const none = await h.call('ha_registry_update', { entity: 'light.bulb_3', area: 'kitchen', confirm: true });
    expect(none.sc.error_code).toBe('confirm_token_invalid');
    expect(h.mock.entityReg.find((e) => e.entity_id === 'light.bulb_3')!.area_id).toBeNull();
  });
  it('with the token it renames, moves and aliases; the next read already shows it', async () => {
    const args = { entity: 'light.bulb_3', name: 'Hallway Lamp', area: 'bedroom', add_aliases: ['hall light'] };
    const p = await h.call('ha_registry_update', args);
    const r = await h.call('ha_registry_update', { ...args, confirm: true, confirm_token: p.sc.confirm_token });
    expect(r.isError).toBe(false); expect(r.sc.status).toBe('done'); expect(r.sc.previous['light.bulb_3']).toEqual({ name: null, area_id: null, aliases: [] });
    expect(h.mock.entityReg.find((e) => e.entity_id === 'light.bulb_3')).toMatchObject({ name: 'Hallway Lamp', area_id: 'bedroom', aliases: ['hall light'] });
    const v = h.home.view('light.bulb_3')!;
    expect(v.name).toBe('Hallway Lamp'); expect(v.area).toBe('Bedroom');
    const byAlias = h.home.resolveOne('hall light'); expect(byAlias.ok && byAlias.entities[0]!.entity_id).toBe('light.bulb_3');
    const w = audit().at(-1); expect(w).toMatchObject({ tool: 'ha_registry_update', result: 'ok', confirmed: true }); expect(w.before['light.bulb_3'].area_id).toBeNull();
    const undo = await h.call('ha_undo', { write_id: r.sc.write_id });
    expect(undo.isError).toBe(true); expect(undo.sc.error_code).toBe('unsupported'); expect(undo.text).toMatch(/ha_registry_update/);
    const same = await h.call('ha_registry_update', { entity: 'light.bulb_3', area: 'Bedroom' });
    expect(same.sc.status).toBe('unchanged');
  });
  it('moves several entities at once, but a name is for one', async () => {
    const listBefore = (await h.call('ha_search', { area: 'none', domain: 'sensor' })).sc.count;
    const p = await h.call('ha_registry_update', { entity: ['sensor.a', 'sensor.b'], area: 'Kitchen' });
    expect(p.sc.changes.length).toBe(2);
    const r = await h.call('ha_registry_update', { entity: ['sensor.a', 'sensor.b'], area: 'Kitchen', confirm: true, confirm_token: p.sc.confirm_token });
    expect(r.sc.status).toBe('done'); expect(h.home.view('sensor.b')!.area).toBe('Kitchen');
    expect((await h.call('ha_search', { area: 'none', domain: 'sensor' })).sc.count).toBe(listBefore - 2);
    expect((await h.call('ha_registry_update', { entity: ['sensor.a', 'sensor.b'], name: 'Both' })).sc.error_code).toBe('invalid_argument');
  });
  it('explains what it cannot do', async () => {
    expect((await h.call('ha_registry_update', { entity: 'sensor.a' })).sc.error_code).toBe('invalid_argument');
    const area = await h.call('ha_registry_update', { entity: 'sensor.a', area: 'Atlantis' });
    expect(area.sc.error_code).toBe('area_not_found'); expect(area.sc.valid_options).toContain('Kitchen');
    const yaml = await h.call('ha_registry_update', { entity: 'sensor.yaml_only', area: 'Kitchen' });
    expect(yaml.sc.error_code).toBe('unsupported'); expect(yaml.text).toMatch(/no registry entry/);
    const out = await h.call('ha_registry_update', { entity: 'sensor.a', area: 'none' });
    expect(out.sc.status).toBe('needs_confirmation'); expect(out.text).toMatch(/area Kitchen → no area/);
  });
});

describe('cards carry the richer fields, old fields untouched', () => {
  it('overview: tiles, per-area bars, same title and kind as before', async () => {
    const r = await h.call('ha_overview');
    expect(r.card).toMatchObject({ kind: 'overview', title: 'Test Home' }); expect(r.text).toMatch(/Kitchen: \d\/3 lights on/);
    expect(r.card!.stats.map((s: any) => s.label)).toEqual(expect.arrayContaining(['Lights on', 'Playing', 'Inside']));
    const k = r.card!.rows.find((x: any) => x.label === 'Kitchen'); expect(k.bar).toMatchObject({ kind: 'level' }); expect(k.value).toMatch(/\/3 lights/);
  });
  it('a room view groups devices by kind with chips and bars', async () => {
    const r = await h.call('ha_overview', { area: 'Kitchen' });
    const island = r.card!.rows.find((x: any) => x.entity_id === 'light.kitchen_island');
    expect(island).toMatchObject({ group: 'Lights', chip: 'on', on: true, label: 'Kitchen Island' }); expect(island.bar).toMatchObject({ kind: 'brightness', pct: 50 });
    expect(r.card!.rows.find((x: any) => x.entity_id === 'media_player.kitchen_sonos')).toMatchObject({ group: 'Speakers and TVs', bar: { kind: 'volume', pct: 20 } });
  });
  it('lists without a query group by area; unavailable reads as offline', async () => {
    const r = await h.call('ha_search', { domain: 'media_player' });
    expect(r.card!.rows.map((x: any) => x.group)).toEqual(expect.arrayContaining(['Kitchen', 'No area']));
    const tv = await h.call('ha_get_state', { entity: 'den tv' });
    expect(tv.card!.rows[0]).toMatchObject({ chip: 'offline', tone: 'warn' }); expect(tv.text).toMatch(/unavailable \(device offline or unreachable\)/);
    const none = await h.call('ha_search', { query: 'xylophone quartz' });
    expect(none.isError).toBe(false); expect(none.card!.empty).toMatch(/Nothing matches/);
  });
  it('the logbook is a timeline as well as rows', async () => {
    h.mock.logbook = [{ when: new Date(Date.now() - 60000).toISOString(), name: 'Kitchen Island', entity_id: 'light.kitchen_island', state: 'on', context_user_id: 'u1' }, { when: new Date().toISOString(), name: 'Coffee Maker', entity_id: 'switch.coffee_maker', message: 'turned off', context_domain: 'automation', context_name: 'Night' }];
    const r = await h.call('ha_logbook');
    expect(r.card!.kind).toBe('log'); expect(r.card!.rows.length).toBe(2);
    expect(r.card!.timeline[0]).toMatchObject({ label: 'Coffee Maker', value: 'turned off', by: 'automation Night' });
  });
  it('a finished change offers undo; a preview and a confirmation do not', async () => {
    at(14);
    const done = await h.call('ha_control', { entity: 'coffee maker', action: 'turn_on' });
    expect(done.card).toMatchObject({ kind: 'action', tone: 'ok' }); expect(done.card!.undo).toBe(done.sc.actions[0].write_id); expect(done.card!.rows[0]).toMatchObject({ chip: 'on' });
    const pre = await h.call('ha_control', { entity: 'coffee maker', action: 'turn_off', dry_run: true });
    expect(pre.card!.undo).toBeUndefined();
    const lock = await h.call('ha_security', { entity: 'front door', action: 'unlock' });
    expect(lock.card).toMatchObject({ kind: 'confirm', error_code: 'needs_confirmation' }); expect(lock.card!.undo).toBeUndefined(); expect(lock.card!.hint).toMatch(/clear yes/);
  });
});
