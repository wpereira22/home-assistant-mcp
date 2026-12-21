// The small pure pieces the tools lean on: option and duration matching, log scrubbing, error wording and codes, the
// level bars, and the stricter safety rules (risky buttons, speech at night, the gate for writes that are not services).
import { afterEach, describe, expect, it, vi } from 'vitest';
import { matchOption, parseDuration, scrub } from '../src/tools-more.js';
import { barOf, explainHaError, fail, failWith, groupedRows } from '../src/cards.js';
import { classify, quietHours } from '../src/safety.js';
import { writeGate } from '../src/actions.js';
import type { EntityView } from '../src/home.js';

const view = (entity_id: string, name: string, state = 'on', attributes: Record<string, any> = {}, area: string | null = null): EntityView =>
  ({ entity_id, domain: entity_id.split('.')[0]!, name, state, attributes, area, area_id: area ? area.toLowerCase() : null, floor: null, floor_id: null, device_id: null, device: null, aliases: [], labels: [], hidden: false, entity_category: null, last_changed: '2026-12-06T10:00:00Z' }) as unknown as EntityView;

afterEach(() => { vi.useRealTimers(); });

describe('matchOption', () => {
  const opts = ['Movie Night', 'Night Light', 'TV', 'Line-In', 'Off'];
  it('takes exact, case-blind and uniquely partial matches', () => {
    expect(matchOption('TV', opts)).toEqual({ ok: true, value: 'TV' });
    expect(matchOption('line in', opts)).toEqual({ ok: true, value: 'Line-In' });
    expect(matchOption('movie', opts)).toEqual({ ok: true, value: 'Movie Night' });
  });
  it('does not pick between two that fit, and lists them', () => {
    const r = matchOption('night', opts); expect(r.ok).toBe(false);
    expect((r as any).close).toEqual(['Movie Night', 'Night Light']);
    expect(matchOption('hdmi 9', opts)).toEqual({ ok: false, close: opts });
    expect(matchOption('', opts).ok).toBe(false);
  });
});

describe('parseDuration', () => {
  it('reads the ways people say a length of time', () => {
    expect(parseDuration('45m')).toBe('0:45:00'); expect(parseDuration('90s')).toBe('0:01:30'); expect(parseDuration('1h30m')).toBe('1:30:00');
    expect(parseDuration('10 minutes')).toBe('0:10:00'); expect(parseDuration('0:45:00')).toBe('0:45:00'); expect(parseDuration('1:05')).toBe('1:05:00');
    expect(parseDuration(300)).toBe('0:05:00'); expect(parseDuration('300')).toBe('0:05:00'); expect(parseDuration('1 hour 15 min')).toBe('1:15:00');
  });
  it('refuses nonsense, zero and absurd lengths', () => {
    for (const bad of ['soon', '', '0', -5, 0, '999 hours', 'abc minutes']) expect(parseDuration(bad as any)).toBeNull();
  });
});

describe('scrub', () => {
  it('covers the shapes the audit found: short bearer tokens, prefixed key names, camera access tokens', () => {
    expect(scrub('Authorization: Bearer abc123short')).not.toContain('abc123short');
    expect(scrub('client_secret=s3cr3t refresh_token: r3fr3sh bot_token=b0t app_key=k3y')).not.toMatch(/s3cr3t|r3fr3sh|b0t\b|k3y/);
    expect(scrub('door code=4321 and pin: 9876')).not.toMatch(/4321|9876/);
    expect(scrub('/api/camera_proxy/camera.x?token=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef')).not.toMatch(/0123456789abcdef/);
    expect(scrub('Kitchen is 71 degrees and the lights are on')).toBe('Kitchen is 71 degrees and the lights are on');
    expect(scrub('request failed with status code: 500')).toBe('request failed with status code: 500');
  });
  it('removes secrets from log lines and keeps the rest', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9abcdefghijklmnopqrstuvwxyz0123456789';
    expect(scrub(`Authorization: Bearer ${jwt}`)).not.toContain(jwt);
    expect(scrub('rtsp://admin:hunter2@speaker.example:554/stream')).toBe('rtsp://[redacted]@speaker.example:554/stream');
    expect(scrub('login failed password=hunter2 for user alex')).toBe('login failed password=[redacted] for user alex');
    expect(scrub('api_key: "abc123", host: nas')).toContain('api_key: "[redacted]');
    expect(scrub('Light kitchen_island became unavailable')).toBe('Light kitchen_island became unavailable');
  });
});

describe('errors', () => {
  it('turns Home Assistant wording into a code and a next step', () => {
    expect(explainHaError('Home Assistant is not reachable right now (websocket down)').code).toBe('ha_unreachable');
    expect(explainHaError('Timeout while waiting for device').code).toBe('timeout');
    expect(explainHaError('Entity light.x does not support this service.').code).toBe('unsupported');
    expect(explainHaError('extra keys not allowed @ data[\'colour\']').code).toBe('invalid_argument');
    expect(explainHaError('Service light.frobnicate not found').code).toBe('not_found');
    expect(explainHaError('Unauthorized').code).toBe('unauthorized');
    const other = explainHaError('something odd'); expect(other.code).toBe('ha_refused'); expect(other.help).toMatch(/ha_error_log/);
    for (const m of ['websocket down', 'timeout', 'not supported', 'invalid', 'not found', 'x']) expect(explainHaError(m).help.length).toBeGreaterThan(20);
  });
  it('fail() always carries a stable code, the message and an error card', () => {
    const plain = fail('Nope.');
    expect(plain.isError).toBe(true); expect(plain.structuredContent).toMatchObject({ ok: false, error: 'Nope.', error_code: 'error' });
    expect((plain.structuredContent.card as any)).toMatchObject({ kind: 'error', error_code: 'error', tone: 'danger' });
    expect(plain.content[0].text).toBe('Nope.'); expect(plain.structuredContent).not.toHaveProperty('candidates');
    const amb = failWith('ambiguous_entity', 'Two lamps match.', { candidates: [{ entity_id: 'light.a', name: 'Lamp A', domain: 'light', area: 'Office', state: 'on', score: 0.1 }, { entity_id: 'light.b', name: 'Lamp B', domain: 'light', area: null, state: 'off', score: 0.2 }] });
    const card = amb.structuredContent.card as any;
    expect(amb.structuredContent.error_code).toBe('ambiguous_entity'); expect(card.tone).toBe('warn');
    expect(card.rows.map((r: any) => r.entity_id)).toEqual(['light.a', 'light.b']); expect(card.hint).toMatch(/entity id/);
    const opt = failWith('invalid_option', 'No such source.', { valid_options: ['TV', 'Line-In'], hint: 'Pick one of the sources.' });
    expect((opt.structuredContent.card as any).chips).toEqual(['TV', 'Line-In']); expect((opt.structuredContent.card as any).hint).toBe('Pick one of the sources.');
    expect(JSON.stringify(amb.structuredContent) + JSON.stringify(opt.structuredContent)).not.toMatch(/\bat \S+ \(.*:\d+:\d+\)/); // no stack traces
  });
});

describe('bars and grouping', () => {
  it('draws a level only where one means something', () => {
    expect(barOf(view('light.a', 'A', 'on', { brightness: 128, color_mode: 'color_temp', color_temp_kelvin: 2700 }))).toMatchObject({ pct: 50, kind: 'brightness' });
    expect(barOf(view('light.a', 'A', 'on', { brightness: 255, color_mode: 'hs', rgb_color: [255, 0, 0] }))).toMatchObject({ pct: 100, color: 'rgb(255,0,0)' });
    expect(barOf(view('light.a', 'A', 'off', { brightness: 128 }))).toBeUndefined();
    expect(barOf(view('media_player.den_tv', 'TV', 'playing', { volume_level: 0.25, is_volume_muted: true }))).toMatchObject({ pct: 25, kind: 'volume', label: 'muted' });
    expect(barOf(view('sensor.b', 'Battery', '12', { device_class: 'battery', unit_of_measurement: '%' }))).toMatchObject({ pct: 12, kind: 'battery' });
    expect(barOf(view('sensor.t', 'Temp', '71', { device_class: 'temperature', unit_of_measurement: '°F' }))).toBeUndefined();
    expect(barOf(view('sensor.b', 'Battery', 'unavailable', { device_class: 'battery', unit_of_measurement: '%' }))).toBeUndefined();
    expect(barOf(view('climate.c', 'Thermostat', 'heat', { current_temperature: 70, temperature: 72, min_temp: 45, max_temp: 95 }))).toMatchObject({ pct: 50, kind: 'temperature', label: '70° → 72°' });
    expect(barOf(view('input_number.n', 'N', '150', { min: 0, max: 100 }))).toMatchObject({ pct: 100 }); // clamped
    expect(barOf(view('switch.s', 'S', 'on'))).toBeUndefined();
  });
  it('groups rows by area, devices before sensors, no-area last, and respects the cap', () => {
    const rows = groupedRows([view('sensor.k', 'Kitchen Temp', '70', {}, 'Kitchen'), view('light.z', 'Zed', 'on'), view('light.k', 'Kitchen Island', 'on', {}, 'Kitchen'), view('switch.b', 'Bed Fan', 'off', {}, 'Bedroom')]);
    expect(rows.map((r) => [r.group, r.entity_id])).toEqual([['Bedroom', 'switch.b'], ['Kitchen', 'light.k'], ['Kitchen', 'sensor.k'], ['No area', 'light.z']]);
    expect(rows[1]!.chip).toBeTruthy(); expect(rows[1]!.sub).toBe('light.k');
    expect(groupedRows([view('light.a', 'A'), view('light.b', 'B'), view('light.c', 'C')], 2)).toHaveLength(2);
  });
});

describe('stricter safety', () => {
  const at = (hour: number) => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date(2026, 11, 6, hour, 30)); };
  it('knows the quiet hours', () => {
    for (const h of [22, 23, 0, 3, 6]) expect(quietHours(new Date(2026, 11, 6, h, 0))).toBe(true);
    for (const h of [7, 9, 13, 18, 21]) expect(quietHours(new Date(2026, 11, 6, h, 59))).toBe(false);
  });
  it('asks before pressing a button that restarts or resets a device, not before a harmless one', () => {
    at(13);
    const press = (v: EntityView) => classify({ domain: 'button', service: 'press', entities: [v], data: {} });
    expect(press(view('button.router_restart', 'Router Restart', 'unknown')).level).toBe('confirm');
    expect(press(view('button.hub_x', 'Hub Factory reset', 'unknown')).level).toBe('confirm');
    expect(press(view('button.sonos_reboot', 'Sonos', 'unknown')).level).toBe('confirm'); // the id says it even when the name does not
    expect(press(view('button.printer_identify', 'Printer Identify', 'unknown')).level).toBe('allow');
  });
  it('asks before anything speaks at night, and lets it through by day', () => {
    const tts = view('tts.example_engine', 'Example TTS', 'unknown'); const sp = view('media_player.kitchen', 'Kitchen Speaker', 'idle');
    const speak = () => classify({ domain: 'tts', service: 'speak', entities: [tts], data: { message: 'hi', media_player_entity_id: 'media_player.kitchen' } });
    const announce = (on: boolean) => classify({ domain: 'media_player', service: 'play_media', entities: [sp], data: { media_content_id: 'x', media_content_type: 'music', ...(on ? { announce: true } : {}) } });
    at(13); expect(speak().level).toBe('allow'); expect(announce(true).level).toBe('allow');
    at(23); const v = speak(); expect(v.level).toBe('confirm'); expect((v as any).reasons.join(' ')).toMatch(/night/);
    expect(announce(true).level).toBe('confirm'); expect(announce(false).level).toBe('allow'); // ordinary playback is the existing rule, unchanged
    expect(classify({ domain: 'assist_satellite', service: 'announce', entities: [], data: { message: 'x' } }).level).toBe('confirm');
    at(5); expect(speak().level).toBe('confirm');
    expect(classify({ domain: 'light', service: 'turn_on', entities: [view('light.a', 'A', 'off')], data: {} }).level).toBe('allow'); // night changes nothing else
  });
  it('writeGate rate-limits writes that are not service calls, like executeAction does', () => {
    const got: (ReturnType<typeof writeGate>)[] = []; for (let i = 0; i < 8; i++) got.push(writeGate());
    expect(got.slice(0, 6).every((g) => g === null)).toBe(true); // six sensitive writes a minute
    expect(got[6]).toMatchObject({ status: 'rate_limited' }); expect(got[6]!.error).toMatch(/wait/);
    expect(writeGate(false)).toBeNull(); // an ordinary write is still inside its own limit
  });
});
