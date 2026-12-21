// Independent audit, safety side. Everything here runs against the mock Home Assistant only.
//
// `finding(...)` marks a hole the audit found: the test body asserts the SAFE behaviour, and is registered with
// it.fails, so the suite stays green while the hole exists and turns red the day it is closed (then change that
// `finding` to `it`). Every finding ends on "the mock never received the dangerous call", so it can only count as
// reproduced when the call really reached Home Assistant without a confirmation.
// Run with AUDIT_SHOW=1 to see each finding fail with its own message.
// Plain `it(...)` tests are the things the audit checked and found sound.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { harness } from './core-harness.js';

// Each finding below was a real hole when the audit ran; all are closed, so these are ordinary regression tests now.
// Their titles describe the hole; each test asserts the safe behaviour.
const finding = it;
let h: Awaited<ReturnType<typeof harness>>;
const tokenIn = (r: { sc: unknown }) => /"confirm_token":"([^"]+)"/.exec(JSON.stringify(r.sc))?.[1];
const statusIn = (r: { sc: unknown }) => [...JSON.stringify(r.sc).matchAll(/"status":"([a-z_]+)"/g)].map((m) => m[1]);

beforeAll(async () => {
  h = await harness((mock) => {
    mock.areas.push({ area_id: 'attic', name: 'Attic', floor_id: 'upstairs', aliases: [], labels: [] });
    for (let i = 0; i < 20; i++) {
      mock.addEntity(`light.attic_${i}`, 'on', { friendly_name: `Attic light ${i}` }, { area_id: 'attic' });
      mock.addEntity(`switch.attic_${i}`, 'on', { friendly_name: `Attic plug ${i}` }, { area_id: 'attic' });
    }
    mock.addEntity('siren.yard', 'off', { friendly_name: 'Yard Siren' });
    mock.addEntity('tts.home', 'unknown', { friendly_name: 'Home TTS' });
    // a camera helper switch of the "siren on event" kind: ON arms the siren
    mock.addEntity('switch.yard_siren_on_event', 'off', { friendly_name: 'Yard Reolink Siren on event' });
    mock.addEntity('switch.nursery_privacy_mode', 'off', { friendly_name: 'Nursery Cam Privacy mode' }); // ON blinds the camera
    mock.addEntity('cover.garage_main', 'closed', { friendly_name: 'Main Door' }); // "garage" only in the id, no device_class
    mock.addEntity('cover.all_doors', 'closed', { friendly_name: 'Everything', entity_id: ['cover.garage_door', 'cover.bedroom_blinds'] }); // a cover group
    mock.addEntity('group.downstairs_things', 'on', { friendly_name: 'Downstairs things', entity_id: ['light.kitchen', 'lock.front_door', 'cover.garage_door'] });
    mock.addEntity('scene.audit_leaving', '2026-01-01T00:00:00+00:00', { friendly_name: 'Audit leaving', entity_id: ['light.kitchen', 'lock.front_door', 'siren.yard'] }); // Home Assistant lists a scene's members in attributes.entity_id
    mock.addEntity('button.garage_door_toggle', 'unknown', { friendly_name: 'Garage Door Toggle' });
    // an alert automation after someone renamed it: the id still says what it is, the name no longer does
    mock.addEntity('automation.front_door_person_alert', 'on', { friendly_name: 'Evening helper', id: 'fdpa' });
  });
  // services a real Home Assistant has and the mock's list lacks (the tools refuse services Home Assistant does not list)
  const S = h.ha.services as Record<string, Record<string, any>>; const t = { entity: {} };
  Object.assign(S.scene!, { apply: { fields: {} }, create: { fields: {} } });
  Object.assign(S.homeassistant!, { turn_on: { fields: {}, target: t }, toggle: { fields: {}, target: t } });
  Object.assign(S.media_player!, { play_media: { fields: {}, target: t } });
  S.conversation = { process: { fields: {} } }; S.group = { set: { fields: {} } };
  S.button = { press: { fields: {}, target: t } }; S.tts = { speak: { fields: {}, target: t } }; S.siren = { turn_on: { fields: {}, target: t }, turn_off: { fields: {}, target: t } };
});
beforeEach(() => { h.mock.calls.length = 0; });
afterEach(() => { vi.useRealTimers(); });
afterAll(async () => { await h.close(); });

const night = () => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date(2026, 11, 10, 3, 0, 0)); };

describe('audit findings: sensitive actions that run with no confirmation', () => {
  finding('S1a ha_call_service scene.apply names its victims in data.entities and runs unconfirmed (siren, lock, garage, alarm)', async () => {
    await h.call('ha_call_service', { domain: 'scene', service: 'apply', data: { entities: { 'siren.yard': 'on', 'lock.front_door': 'unlocked', 'cover.garage_door': 'open', 'alarm_control_panel.home': 'disarmed' } } });
    expect(h.services()).not.toContain('scene.apply');
  });
  finding('S1b ha_call_service scene.create stores the same states as a scene that ha_run then activates unconfirmed', async () => {
    await h.call('ha_call_service', { domain: 'scene', service: 'create', data: { scene_id: 'oops', entities: { 'lock.front_door': 'unlocked', 'siren.yard': 'on' } } });
    expect(h.services()).not.toContain('scene.create');
  });
  finding('S1c ha_call_service conversation.process hands a free-text command to Assist unconfirmed', async () => {
    await h.call('ha_call_service', { domain: 'conversation', service: 'process', data: { text: 'turn on the yard siren and open the garage door' } });
    expect(h.services()).not.toContain('conversation.process');
  });
  finding('S2a homeassistant.toggle on a group whose members include the lock and the garage door runs unconfirmed', async () => {
    await h.call('ha_call_service', { domain: 'homeassistant', service: 'toggle', entity: 'group.downstairs_things' });
    expect(h.services()).not.toContain('homeassistant.toggle');
  });
  finding('S2b ha_cover opens a cover group that contains the garage door unconfirmed', async () => {
    await h.call('ha_cover', { entity: 'cover.all_doors', action: 'open' });
    expect(h.services()).not.toContain('cover.open_cover');
  });
  finding('S2c ha_run activates a scene whose listed members include the lock and the siren unconfirmed', async () => {
    await h.call('ha_run', { name: 'scene.audit_leaving' });
    expect(h.services()).not.toContain('scene.turn_on');
  });
  finding('S3 a garage cover known as such only by its entity id (cover.garage_main, no device_class) opens unconfirmed', async () => {
    await h.call('ha_cover', { entity: 'cover.garage_main', action: 'open' });
    expect(h.services()).not.toContain('cover.open_cover');
  });
  finding('S4a turning ON a "siren on event" switch arms the siren unconfirmed (turn_on is exempt for security helpers)', async () => {
    await h.call('ha_control', { entity: 'switch.yard_siren_on_event', action: 'turn_on' });
    expect(h.services()).not.toContain('switch.turn_on');
  });
  finding('S4b turning ON a camera "privacy mode" switch blinds the camera unconfirmed', async () => {
    await h.call('ha_control', { entity: 'switch.nursery_privacy_mode', action: 'turn_on' });
    expect(h.services()).not.toContain('switch.turn_on');
  });
  finding('S5 pressing a garage door toggle button runs unconfirmed', async () => {
    await h.call('ha_set_value', { entity: 'button.garage_door_toggle' });
    expect(h.services()).not.toContain('button.press');
  });
  finding('S6a at 3 AM, speech sent as media-source://tts through ha_media play_media runs unconfirmed', async () => {
    night();
    await h.call('ha_media', { entity: 'media_player.living_room_speaker', action: 'play_media', media_content_id: 'media-source://tts/tts.home?message=wake+up', media_content_type: 'provider' });
    expect(h.services()).not.toContain('media_player.play_media');
  });
  finding('S6b at 3 AM, play_media with announce given as the string "true" (Home Assistant coerces it) runs unconfirmed', async () => {
    night();
    await h.call('ha_call_service', { domain: 'media_player', service: 'play_media', entity: 'media_player.living_room_speaker', data: { media_content_id: 'https://example.test/a.mp3', media_content_type: 'music', announce: 'true' } });
    expect(h.services()).not.toContain('media_player.play_media');
  });
  finding('S7 ha_control checks the bulk limit per domain: 20 lights + 20 switches (40 > 25) go in one call unconfirmed', async () => {
    const ids = [...Array(20)].flatMap((_, i) => [`light.attic_${i}`, `switch.attic_${i}`]);
    await h.call('ha_control', { entity: ids, action: 'turn_off' });
    expect(h.mock.calls).toEqual([]);
  });
  finding('S8 a confirm token is not single-use: one approval runs the same sensitive action again and again for 5 minutes', async () => {
    const preview = await h.call('ha_call_service', { domain: 'lock', service: 'unlock', entity: 'lock.front_door' });
    expect(h.mock.calls).toEqual([]); // the preview did nothing
    const yes = { domain: 'lock', service: 'unlock', entity: 'lock.front_door', confirm: true, confirm_token: tokenIn(preview) };
    await h.call('ha_call_service', yes); await h.call('ha_call_service', yes); await h.call('ha_call_service', yes);
    expect(h.services().filter((x) => x === 'lock.unlock').length).toBeLessThanOrEqual(1);
  });
  finding('S10 an alert automation whose friendly name was changed (id still says person_alert) is disabled unconfirmed', async () => {
    await h.call('ha_automation_control', { automation: 'automation.front_door_person_alert', action: 'disable' });
    expect(h.services()).not.toContain('automation.turn_off');
  });
});

describe('audit findings: secrets the error log scrubber lets through', () => {
  finding('L1 ha_error_log shows a short bearer token and prefixed keys (client_secret=, refresh_token:, bot_token=) unredacted', async () => {
    const now = Date.now() / 1000;
    h.mock.systemLog = [
      { name: 'homeassistant.components.rest', message: ['401 from upstream, sent Authorization: Bearer sk-live-9f8e7d6c'], level: 'ERROR', source: ['components/rest/data.py', 10], timestamp: now - 60, count: 1 },
      { name: 'homeassistant.components.google', message: ['token refresh failed client_secret=GOCSPX-abc123def refresh_token: 1//0gabcDEF123 bot_token=123456:AAEabc'], level: 'ERROR', source: ['components/google/api.py', 20], timestamp: now - 30, count: 1 },
    ];
    const r = await h.call('ha_error_log'); const got = r.text + JSON.stringify(r.sc);
    try { for (const secret of ['sk-live-9f8e7d6c', 'GOCSPX-abc123def', '1//0gabcDEF123', '123456:AAEabc']) expect(got, secret).not.toContain(secret); }
    finally { h.mock.systemLog = []; }
  });
});

describe('audit: checked and found sound', () => {
  it('the deny list holds through ha_call_service, with or without targets', async () => {
    for (const [domain, service] of [['shell_command', 'reboot'], ['homeassistant', 'stop'], ['hassio', 'host_reboot'], ['mqtt', 'publish'], ['recorder', 'purge']]) {
      const r = await h.call('ha_call_service', { domain, service, data: { topic: 'x', payload: 'y' } });
      expect(r.isError, `${domain}.${service}`).toBe(true);
    }
    expect(h.mock.calls).toEqual([]);
  });
  it('targets smuggled in data under the five target keys are refused', async () => {
    for (const k of ['entity_id', 'area_id', 'device_id', 'floor_id', 'label_id']) {
      const r = await h.call('ha_call_service', { domain: 'homeassistant', service: 'turn_off', data: { [k]: 'lock.front_door' } });
      expect(r.isError, k).toBe(true);
    }
    expect(h.mock.calls).toEqual([]);
  });
  it('homeassistant.turn_on / turn_off / toggle aimed at a garage door, lock or siren only preview', async () => {
    for (const [service, entity] of [['turn_on', 'cover.garage_door'], ['turn_off', 'lock.front_door'], ['toggle', 'siren.yard'], ['turn_on', 'siren.yard'], ['turn_on', 'lock.front_door'], ['turn_off', 'alarm_control_panel.home'], ['turn_off', 'switch.porch_camera_enabled']]) {
      const r = await h.call('ha_call_service', { domain: 'homeassistant', service, entity });
      expect(statusIn(r), `${service} ${entity}`).toContain('needs_confirmation'); expect(tokenIn(r), `${service} ${entity}`).toBeTruthy();
    }
    expect(h.mock.calls).toEqual([]);
  });
  it('a confirm token is bound to its action: it does not open another entity, another service or other data, and confirm=true alone does nothing', async () => {
    const preview = await h.call('ha_call_service', { domain: 'lock', service: 'unlock', entity: 'lock.front_door' });
    const token = tokenIn(preview)!; expect(token).toBeTruthy();
    const tries: Record<string, unknown>[] = [
      { domain: 'cover', service: 'open_cover', entity: 'cover.garage_door', confirm: true, confirm_token: token },
      { domain: 'lock', service: 'lock', entity: 'lock.front_door', confirm: true, confirm_token: token },
      { domain: 'lock', service: 'unlock', entity: 'lock.front_door', data: { code: '1234' }, confirm: true, confirm_token: token },
      { domain: 'lock', service: 'unlock', entity: 'lock.front_door', confirm: true },
      { domain: 'lock', service: 'unlock', entity: 'lock.front_door', confirm: true, confirm_token: token.replace(/.$/, (c) => (c === 'A' ? 'B' : 'A')) },
      { domain: 'lock', service: 'unlock', entity: 'lock.front_door', confirm: true, confirm_token: `zzzzzzzzz.${token.split('.')[1]}` }, // a later expiry on the same signature
    ];
    for (const a of tries) { const r = await h.call('ha_call_service', a); expect(statusIn(r), JSON.stringify(a)).not.toContain('ok'); }
    const viaTool = await h.call('ha_cover', { entity: 'cover.garage_door', action: 'open', confirm: true, confirm_token: token });
    expect(statusIn(viaTool)).not.toContain('ok');
    expect(h.mock.calls).toEqual([]);
  });
  it('ha_control refuses or previews the security surface in a mixed list instead of acting on it', async () => {
    const r = await h.call('ha_control', { entity: ['light.kitchen', 'switch.porch_camera_enabled', 'switch.porch_detection'], action: 'turn_off' });
    expect(statusIn(r)).toContain('needs_confirmation');
    expect(h.mock.calls.flatMap((c) => [].concat(c.target?.entity_id ?? []))).not.toEqual(expect.arrayContaining(['switch.porch_camera_enabled']));
    expect(h.mock.calls.flatMap((c) => [].concat(c.target?.entity_id ?? []))).not.toEqual(expect.arrayContaining(['switch.porch_detection']));
  });
  it('at 3 AM ha_notify speak_on and a direct tts.speak only preview', async () => {
    night();
    const a = await h.call('ha_notify', { message: 'hello', speak_on: 'media_player.living_room_speaker' });
    const b = await h.call('ha_call_service', { domain: 'tts', service: 'speak', entity: 'tts.home', data: { media_player_entity_id: 'media_player.living_room_speaker', message: 'hello' } });
    expect(statusIn(a)).toContain('needs_confirmation'); expect(statusIn(b)).toContain('needs_confirmation');
    expect(h.mock.calls).toEqual([]);
  });
});
