// Everyday control through real tool calls: richer lights, fans and vacuums, speakers, the thermostat, and the shape of
// every failure (what happened, why, what to call next, plus a stable error_code). Mock Home Assistant only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { harness } from './core-harness.js';

let h: Awaited<ReturnType<typeof harness>>;
const last = () => h.mock.calls.at(-1)!;

beforeAll(async () => {
  h = await harness((m) => {
    Object.assign(m.states.get('light.kitchen_island')!.attributes, { supported_color_modes: ['color_temp', 'xy'], min_color_temp_kelvin: 2000, max_color_temp_kelvin: 6500 });
    m.addEntity('light.plain_bulb', 'on', { friendly_name: 'Pantry Bulb', brightness: 255, supported_color_modes: ['brightness'], color_mode: 'brightness' }, { area_id: 'kitchen' });
    m.addEntity('light.rgb_strip', 'on', { friendly_name: 'Desk Strip', brightness: 100, supported_color_modes: ['rgb'], color_mode: 'rgb', rgb_color: [255, 0, 0], effect_list: ['', 'candle', 'Rainbow'] }, { area_id: 'bedroom' });
    m.addEntity('light.offline_lamp', 'unavailable', { friendly_name: 'Hall Lamp' }, { area_id: 'bedroom' });
    m.addEntity('fan.office_fan', 'off', { friendly_name: 'Office Fan', percentage: 0 });
    m.addEntity('vacuum.robo', 'docked', { friendly_name: 'Robo', battery_level: 80 });
    m.addEntity('media_player.kitchen_sonos', 'paused', { friendly_name: 'Kitchen Speaker', volume_level: 0.2, is_volume_muted: false }, { area_id: 'kitchen' });
    m.addEntity('media_player.kitchen_ma', 'playing', { friendly_name: 'Kitchen Speaker', volume_level: 0.2 }, { area_id: 'kitchen' });
    m.addEntity('media_player.den_tv', 'unavailable', { friendly_name: 'Den TV' });
    Object.assign(m.states.get('climate.hallway')!.attributes, { hvac_modes: ['off', 'heat', 'cool'], min_temp: 45, max_temp: 92, preset_modes: ['eco', 'away'], fan_modes: ['auto', 'on'], temperature_unit: '°F' });
    m.addEntity('humidifier.bedroom', 'on', { friendly_name: 'Bedroom Humidifier', humidity: 40, current_humidity: 35, min_humidity: 30, max_humidity: 60, available_modes: ['auto', 'sleep'] });
  });
});
afterAll(async () => { await h.close(); });

describe('ha_control: richer lights', () => {
  it('relative brightness goes to Home Assistant as a step', async () => {
    const r = await h.call('ha_control', { entity: 'kitchen island', action: 'turn_on', brightness_step_pct: -20 });
    expect(r.sc.status).toBe('done'); expect(last()).toMatchObject({ domain: 'light', service: 'turn_on', data: { brightness_step_pct: -20 }, target: { entity_id: ['light.kitchen_island'] } });
  });
  it('colour by name: whites become a colour temperature, colours a CSS name, and lights that cannot do it are skipped by name', async () => {
    const before = h.mock.calls.length;
    const w = await h.call('ha_control', { entity: ['kitchen island', 'pantry bulb'], action: 'turn_on', color_name: 'Warm White' });
    expect(w.sc.status).toBe('done'); expect(h.mock.calls.length).toBe(before + 1);
    expect(last()).toMatchObject({ data: { color_temp_kelvin: 2700 }, target: { entity_id: ['light.kitchen_island'] } });
    expect(w.text).toMatch(/Skipped: Pantry Bulb has no white tones/); expect(w.sc.skipped).toEqual(['Pantry Bulb has no white tones']);
    await h.call('ha_control', { entity: 'desk strip', action: 'turn_on', color_name: 'teal', brightness_pct: 60 });
    expect(last().data).toEqual({ brightness_pct: 60, color_name: 'teal' });
    const bad = await h.call('ha_control', { entity: 'desk strip', action: 'turn_on', color_name: 'blurple' });
    expect(bad.isError).toBe(true); expect(bad.sc.error_code).toBe('invalid_option'); expect(bad.sc.valid_options).toEqual(expect.arrayContaining(['red', 'warm white', 'daylight']));
    const none = await h.call('ha_control', { entity: 'pantry bulb', action: 'turn_on', color_name: 'red' });
    expect(none.isError).toBe(true); expect(none.sc.error_code).toBe('unsupported'); expect(none.text).toMatch(/Pantry Bulb is white only/);
  });
  it('"warmer" steps each light from its own tone and leaves lights that are off alone', async () => {
    const cur = h.mock.states.get('light.kitchen_island')!.attributes.color_temp_kelvin as number;
    const r = await h.call('ha_control', { entity: ['kitchen island', 'kitchen cupboards'], action: 'turn_on', warmth: 'warmer' });
    expect(r.sc.status).toBe('done'); expect(last()).toMatchObject({ data: { color_temp_kelvin: cur - 500 }, target: { entity_id: ['light.kitchen_island'] } });
    expect(r.text).toMatch(/Kitchen Cupboards is off/); expect(h.mock.states.get('light.kitchen_cupboards')!.state).toBe('off');
  });
  it('effects are matched against the light\'s own list', async () => {
    await h.call('ha_control', { entity: 'desk strip', action: 'turn_on', effect: 'rainbow' });
    expect(last().data).toEqual({ effect: 'Rainbow' });
    const bad = await h.call('ha_control', { entity: 'desk strip', action: 'turn_on', effect: 'disco' });
    expect(bad.sc.error_code).toBe('invalid_option'); expect(bad.sc.valid_options).toEqual(['candle', 'Rainbow']); expect(bad.text).toMatch(/Effects: candle, Rainbow/);
  });
  it('rejects settings that cannot apply, before calling anything', async () => {
    const before = h.mock.calls.length;
    expect((await h.call('ha_control', { entity: 'kitchen island', action: 'turn_off', brightness_pct: 10 })).sc.error_code).toBe('invalid_argument');
    expect((await h.call('ha_control', { entity: 'coffee maker', action: 'turn_on', brightness_pct: 10 })).sc.error_code).toBe('wrong_domain');
    expect((await h.call('ha_control', { entity: 'kitchen island', action: 'turn_on', color_name: 'red', color_temp_kelvin: 3000 })).sc.error_code).toBe('invalid_argument');
    expect((await h.call('ha_control', { entity: 'kitchen island', action: 'turn_on', percentage: 50 })).sc.error_code).toBe('wrong_domain');
    const lock = await h.call('ha_control', { entity: 'lock.front_door', action: 'turn_off' });
    expect(lock.sc.error_code).toBe('wrong_domain'); expect(lock.text).toMatch(/ha_security/);
    expect(h.mock.calls.length).toBe(before);
  });
});

describe('ha_control: targets', () => {
  it('floor + domain with "except" an area', async () => {
    const r = await h.call('ha_control', { floor: 'ground floor', domain: 'light', except: 'garage', action: 'turn_off', dry_run: true });
    expect(r.sc.status).toBe('preview');
    const ids = r.sc.actions[0].changes.map((c: any) => c.entity_id);
    expect(ids).toEqual(expect.arrayContaining(['light.kitchen_island', 'light.reading_lamp_1', 'light.reading_lamp_2']));
    expect(ids.some((id: string) => id.includes('strip_segment'))).toBe(false); expect(ids).not.toContain('light.bedside');
  });
  it('fans take a speed; a vacuum starts and returns to its dock', async () => {
    const f = await h.call('ha_control', { entity: 'office fan', action: 'turn_on', percentage: 40 });
    expect(f.sc.status).toBe('done'); expect(last()).toMatchObject({ domain: 'fan', service: 'turn_on', data: { percentage: 40 } });
    await h.call('ha_control', { entity: 'robo', action: 'turn_on' }); expect(last()).toMatchObject({ domain: 'vacuum', service: 'start' });
    await h.call('ha_control', { entity: 'robo', action: 'turn_off' }); expect(last()).toMatchObject({ domain: 'vacuum', service: 'return_to_base' });
    const t = await h.call('ha_control', { entity: 'robo', action: 'toggle' });
    expect(t.isError).toBe(true); expect(t.sc.error_code).toBe('unsupported');
  });
  it('says when a target is offline instead of reporting a plain success', async () => {
    const r = await h.call('ha_control', { entity: ['hall lamp', 'desk strip'], action: 'turn_off' });
    expect(r.text).toMatch(/Offline, so no response expected: Hall Lamp/); expect(r.sc.offline).toEqual(['light.offline_lamp']);
  });
});

describe('failures say what, why and what next, with a stable code', () => {
  it('ambiguous name: candidates in text, data and card', async () => {
    const r = await h.call('ha_control', { entity: 'reading lamp', action: 'turn_on' });
    expect(r.isError).toBe(true); expect(r.sc).toMatchObject({ ok: false, error_code: 'ambiguous_entity' });
    expect(r.sc.candidates.map((c: any) => c.entity_id).sort()).toEqual(['light.reading_lamp_1', 'light.reading_lamp_2']);
    expect(r.text).toMatch(/light\.reading_lamp_1.*light\.reading_lamp_2/s);
    expect(r.card).toMatchObject({ kind: 'error', error_code: 'ambiguous_entity', title: 'Which one?' }); expect(r.card!.rows.length).toBe(2); expect(r.card!.hint).toBeTruthy();
    expect(r.text).not.toMatch(/\bat \w+ \(|Error:|\.ts:\d+/);
  });
  it('unknown names, areas and floors each have their own code and list what exists', async () => {
    const nf = await h.call('ha_get_state', { entity: 'flux capacitor' });
    expect(nf.sc.error_code).toBe('entity_not_found'); expect(nf.text).toMatch(/ha_search/);
    const area = await h.call('ha_control', { area: 'Atlantis', domain: 'light', action: 'turn_off' });
    expect(area.sc.error_code).toBe('area_not_found'); expect(area.text).toMatch(/Kitchen/);
    const ov = await h.call('ha_overview', { area: 'Atlantis' });
    expect(ov.sc.error_code).toBe('area_not_found'); expect(ov.sc.valid_options).toEqual(['Bedroom', 'Garage', 'Kitchen', 'Living Room']); expect(ov.card!.chips).toContain('Kitchen');
    expect((await h.call('ha_control', { floor: 'attic', domain: 'light', action: 'turn_off' })).sc.error_code).toBe('floor_not_found');
    expect((await h.call('ha_control', { area: 'Kitchen', action: 'turn_off' })).sc.error_code).toBe('invalid_target');
    expect((await h.call('ha_search', { domain: 'toaster' })).sc.error_code).toBe('invalid_option');
    expect((await h.call('ha_call_service', { domain: 'light', service: 'explode' })).sc.error_code).toBe('not_found');
    expect((await h.call('ha_logbook', { start: 'yesterday-ish' })).sc.error_code).toBe('invalid_argument');
  });
  it('a refusal by Home Assistant is explained, a blocked service is final', async () => {
    const r = await h.call('ha_climate', { temperature: 91 });
    expect(r.isError).toBe(true); expect(r.sc.status).toBe('error'); expect(r.sc.error_code).toBe('invalid_argument'); expect(r.text).toMatch(/Why\/next:/); expect(r.card).toMatchObject({ kind: 'action', tone: 'danger' });
    const b = await h.call('ha_call_service', { domain: 'shell_command', service: 'reboot' });
    expect(b.sc.error_code).toBe('blocked'); expect(b.sc.hint).toMatch(/do not retry/);
  });
  it('Home Assistant unreachable is one clear sentence', async () => {
    (h.ha as any).connected = false;
    try { const r = await h.call('ha_overview'); expect(r.isError).toBe(true); expect(r.sc.error_code).toBe('ha_unreachable'); expect(r.text).toMatch(/try again in a moment/); expect((await h.call('ha_health')).isError).toBe(false); }
    finally { (h.ha as any).connected = true; }
  });
});

describe('ha_media', () => {
  it('validates before sending and matches sources loosely', async () => {
    const before = h.mock.calls.length;
    expect((await h.call('ha_media', { entity: 'media_player.living_room_speaker', action: 'volume_set' })).sc.error_code).toBe('invalid_argument');
    const src = await h.call('ha_media', { entity: 'media_player.living_room_speaker', action: 'select_source', source: 'HDMI 9' });
    expect(src.sc.error_code).toBe('invalid_option'); expect(src.sc.valid_options).toEqual(['TV', 'Line-in']);
    expect((await h.call('ha_media', { entity: 'media_player.living_room_speaker', action: 'shuffle' })).sc.error_code).toBe('invalid_argument');
    expect((await h.call('ha_media', { entity: 'media_player.living_room_speaker', action: 'join' })).sc.error_code).toBe('invalid_argument');
    expect((await h.call('ha_media', { entity: 'den tv', action: 'play' })).sc.error_code).toBe('entity_unavailable');
    expect((await h.call('ha_media', { entity: 'light.kitchen_island', action: 'pause' })).sc.error_code).toBe('wrong_domain');
    expect(h.mock.calls.length).toBe(before);
    await h.call('ha_media', { entity: 'media_player.living_room_speaker', action: 'select_source', source: 'line in' });
    expect(last()).toMatchObject({ service: 'select_source', data: { source: 'Line-in' } });
  });
  it('never picks between twin players, but can pause several named ones', async () => {
    const before = h.mock.calls.length;
    const r = await h.call('ha_media', { entity: 'kitchen speaker', action: 'play' });
    expect(r.isError).toBe(true); expect(r.sc.error_code).toBe('ambiguous_entity'); expect(r.sc.candidates.map((c: any) => c.entity_id).sort()).toEqual(['media_player.kitchen_ma', 'media_player.kitchen_sonos']);
    expect(h.mock.calls.length).toBe(before);
    const p = await h.call('ha_media', { entity: ['media_player.kitchen_ma', 'media_player.living_room_speaker'], action: 'pause' });
    expect(p.sc.status).toBe('done'); expect(last().target.entity_id).toEqual(['media_player.kitchen_ma', 'media_player.living_room_speaker']);
  });
  it('play, shuffle, repeat and grouping change only what was named', async () => {
    await h.call('ha_media', { entity: 'media_player.kitchen_sonos', action: 'play' });
    expect(last()).toMatchObject({ service: 'media_play', data: {} }); expect(h.mock.states.get('media_player.kitchen_sonos')!.attributes.volume_level).toBe(0.2);
    await h.call('ha_media', { entity: 'media_player.kitchen_sonos', action: 'shuffle', shuffle: true }); expect(last()).toMatchObject({ service: 'shuffle_set', data: { shuffle: true } });
    await h.call('ha_media', { entity: 'media_player.kitchen_sonos', action: 'repeat', repeat: 'all' }); expect(last()).toMatchObject({ service: 'repeat_set', data: { repeat: 'all' } });
    await h.call('ha_media', { entity: 'media_player.kitchen_sonos', action: 'join', group_with: 'media_player.living_room_speaker' });
    expect(last()).toMatchObject({ service: 'join', data: { group_members: ['media_player.living_room_speaker'] }, target: { entity_id: ['media_player.kitchen_sonos'] } });
    expect(h.mock.calls.filter((c) => c.service === 'volume_set').length).toBe(0);
  });
});

describe('ha_climate', () => {
  it('checks range and modes against the device, then sets', async () => {
    const before = h.mock.calls.length;
    const hot = await h.call('ha_climate', { temperature: 99 });
    expect(hot.sc.error_code).toBe('out_of_range'); expect(hot.sc).toMatchObject({ min: 45, max: 92 }); expect(hot.text).toMatch(/45 to 92°F/);
    const mode = await h.call('ha_climate', { hvac_mode: 'dry' });
    expect(mode.sc.error_code).toBe('invalid_option'); expect(mode.sc.valid_options).toEqual(['off', 'heat', 'cool']);
    expect((await h.call('ha_climate', { preset_mode: 'party' })).sc.valid_options).toEqual(['eco', 'away']);
    expect((await h.call('ha_climate', {})).sc.error_code).toBe('invalid_argument');
    expect((await h.call('ha_climate', { target_temp_low: 60 })).sc.error_code).toBe('invalid_argument');
    expect(h.mock.calls.length).toBe(before);
    const ok = await h.call('ha_climate', { temperature: 70, preset_mode: 'Eco' });
    expect(ok.sc.status).toBe('done'); expect(h.mock.calls.slice(-2).map((c) => [c.service, c.data])).toEqual([['set_temperature', { temperature: 70 }], ['set_preset_mode', { preset_mode: 'eco' }]]);
    expect(ok.text).toMatch(/set 68° now 67° → heat set 70° now 67°/);
  });
  it('covers a humidifier, and says what does not apply to it', async () => {
    const r = await h.call('ha_climate', { entity: 'bedroom humidifier', humidity: 45, preset_mode: 'sleep' });
    expect(r.sc.status).toBe('done'); expect(h.mock.calls.slice(-2).map((c) => `${c.domain}.${c.service}`)).toEqual(['humidifier.set_humidity', 'humidifier.set_mode']);
    expect((await h.call('ha_climate', { entity: 'bedroom humidifier', humidity: 90 })).sc.error_code).toBe('out_of_range');
    expect((await h.call('ha_climate', { entity: 'bedroom humidifier', temperature: 70 })).sc.error_code).toBe('wrong_domain');
    expect((await h.call('ha_climate', { entity: 'light.kitchen_island', temperature: 70 })).sc.error_code).toBe('wrong_domain');
  });
});
