// Shared fixtures for the intelligence-layer tests: made-up entities with a chosen "since when".
// Nothing here talks to a real Home Assistant.
import type { MockHa } from './mock-ha.js';
import type { HaApi } from '../src/ha/types.js';

export const MIN = 60_000, HOUR = 3_600_000, DAY = 86_400_000;
const reg = (entity_id: string, attributes: Record<string, any>, extra: Record<string, any> = {}) => ({ entity_id, name: null, original_name: attributes.friendly_name, device_id: null, area_id: null, disabled_by: null, hidden_by: null, entity_category: null, aliases: [], labels: [], ...extra });

/** Add an entity to the mock (before it connects) whose state began `agoMin` minutes ago. */
export function put(mock: MockHa, entity_id: string, state: string, attributes: Record<string, any> = {}, o: { agoMin?: number; reportedAgoMin?: number; reg?: Record<string, any>; base?: number } = {}): void {
  const base = o.base ?? Date.now();
  const changed = new Date(base - (o.agoMin ?? 0) * MIN).toISOString();
  const updated = new Date(base - (o.reportedAgoMin ?? o.agoMin ?? 0) * MIN).toISOString();
  (mock.states as Map<string, any>).set(entity_id, { entity_id, state, attributes, last_changed: changed, last_updated: updated, last_reported: updated });
  mock.entityReg = mock.entityReg.filter((e) => e.entity_id !== entity_id);
  mock.entityReg.push(reg(entity_id, attributes, o.reg));
}
/** Change a state in the connected client's cache directly (no websocket round trip), with a chosen "since when". */
export function live(ha: HaApi, entity_id: string, state: string, o: { agoMin?: number; reportedAgoMin?: number; attrs?: Record<string, any>; base?: number } = {}): void {
  const cur = ha.states.get(entity_id); if (!cur) throw new Error(`no such entity in the test house: ${entity_id}`);
  const base = o.base ?? Date.now();
  const changed = new Date(base - (o.agoMin ?? 0) * MIN).toISOString();
  const updated = new Date(base - (o.reportedAgoMin ?? o.agoMin ?? 0) * MIN).toISOString();
  ha.states.set(entity_id, { ...cur, state, attributes: { ...cur.attributes, ...(o.attrs ?? {}) }, last_changed: changed, last_updated: updated, last_reported: updated } as any);
}
/** Snapshot and restore of the client cache, so each test starts from the same quiet house. */
export const freeze = (ha: HaApi) => new Map([...ha.states].map(([k, v]) => [k, { ...v, attributes: { ...v.attributes } }]));
export const thaw = (ha: HaApi, snap: Map<string, any>) => { ha.states = new Map([...snap].map(([k, v]) => [k, { ...v, attributes: { ...v.attributes } }])); };

// ---------- a small house with everything the intelligence layer looks at ----------
/** Thursday 3:00 PM and Thursday 3:00 AM in the mock's time zone (America/New_York). Tests pin the clock to one of them. */
export const AFTERNOON = Date.parse('2026-12-10T20:00:00Z');
export const NIGHT = Date.parse('2026-12-10T08:00:00Z');
/** Adds presence, door and window sensors, a battery, a tracker, the Garden lights and mode switches to the mock's test house. Everything starts healthy. */
export function intelHouse(mock: MockHa): void {
  put(mock, 'person.alex', 'home', { friendly_name: 'Alex', source: 'device_tracker.alex_phone' });
  put(mock, 'device_tracker.alex_phone', 'home', { friendly_name: 'Alex Phone', source_type: 'gps' });
  put(mock, 'sensor.alex_phone_location_permission', 'Always', { friendly_name: 'Alex Phone Location permission' });
  put(mock, 'binary_sensor.kitchen_occupancy', 'on', { friendly_name: 'Kitchen Occupancy', device_class: 'occupancy' }, { reg: { area_id: 'kitchen' } });
  put(mock, 'binary_sensor.living_room_occupancy', 'on', { friendly_name: 'Living Room Occupancy', device_class: 'occupancy' }, { reg: { area_id: 'living_room' } });
  put(mock, 'binary_sensor.bedroom_occupancy', 'off', { friendly_name: 'Bedroom Occupancy', device_class: 'occupancy' }, { reg: { area_id: 'bedroom' } });
  put(mock, 'binary_sensor.hall_motion', 'off', { friendly_name: 'Hall Motion', device_class: 'motion' });
  put(mock, 'binary_sensor.front_door_contact', 'off', { friendly_name: 'Front Door Contact', device_class: 'door' });
  put(mock, 'binary_sensor.kitchen_window', 'off', { friendly_name: 'Kitchen Window', device_class: 'window' }, { reg: { area_id: 'kitchen' } });
  put(mock, 'sensor.hall_switch_battery', '80', { friendly_name: 'Hall Switch Battery', device_class: 'battery', unit_of_measurement: '%' });
  put(mock, 'sensor.laundry_humidity', '45', { friendly_name: 'Laundry Humidity', device_class: 'humidity', unit_of_measurement: '%' });
  put(mock, 'update.example_core_update', 'off', { friendly_name: 'Home Assistant Core Update', title: 'Home Assistant Core', installed_version: '2026.11.3', latest_version: '2026.11.3' });
  put(mock, 'light.garden_1', 'off', { friendly_name: 'Garden 1' });
  put(mock, 'light.garden_2', 'off', { friendly_name: 'Garden 2' });
  put(mock, 'sensor.garden_1_status', 'Available', { friendly_name: 'Garden 1 Status' });
  put(mock, 'input_boolean.sleep_mode', 'off', { friendly_name: 'Sleep Mode' });
  put(mock, 'input_boolean.auto_lights', 'on', { friendly_name: 'Auto Lights' });
  put(mock, 'siren.porch_siren', 'off', { friendly_name: 'Porch Siren' });
  put(mock, 'script.morning_routine', 'off', { friendly_name: 'Good Morning' });
  put(mock, 'input_select.alex_location', 'Home', { friendly_name: 'Alex Location', options: ['Home', 'Away'] });
  put(mock, 'sensor.alex_presence', 'Home', { friendly_name: 'Alex presence' });
  put(mock, 'media_player.den_speaker', 'idle', { friendly_name: 'Den Speaker', volume_level: 0.2 });
  put(mock, 'media_player.den_speaker_2', 'idle', { friendly_name: 'Den Speaker', volume_level: 0.2 });
  put(mock, 'sensor.attic_probe_temperature', '61', { friendly_name: 'Attic Probe Temperature', device_class: 'temperature', unit_of_measurement: '°F' });
  put(mock, 'sensor.attic_probe_humidity', '40', { friendly_name: 'Attic Probe Humidity', device_class: 'humidity', unit_of_measurement: '%' });
  put(mock, 'scene.concentrate_living_room', '2026-01-01T00:00:00+00:00', { friendly_name: 'Living Room Concentrate' }, { reg: { area_id: 'living_room' } });
}
/** Gives every cached state its own "since" a couple of hours before `base`, so nothing looks like a restart or a fresh change. */
export function settle(ha: HaApi, base: number): void {
  let i = 0;
  for (const [id, s] of [...ha.states]) { const t = new Date(base - (120 + i++) * MIN).toISOString(); ha.states.set(id, { ...s, last_changed: t, last_updated: t, last_reported: t } as any); }
}
/** Waits until the client cache shows what the mock was just told. */
export async function until(ok: () => boolean, ms = 2000): Promise<void> {
  for (let i = 0; i < ms / 20 && !ok(); i++) await new Promise((r) => setTimeout(r, 20));
  if (!ok()) throw new Error('the mock did not reach the expected state in time');
}
/** One audit line as the write path records a command that Home Assistant accepted and the device ignored. */
export const ignoredWrite = (id: string, tsIso: string, action = 'light.turn_on') => JSON.stringify({ tool: 'ha_control', action, entities: [id], data: {}, note: `no state change observed for ${id}`, id: `w_t${Math.abs(Date.parse(tsIso)) % 1e6}${id.length}`, result: 'ok', sensitive: false, ms: 4102, ts: tsIso, client: 'test', source: 'local' });
