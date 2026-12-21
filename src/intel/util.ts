// What every intelligence module reads from: one snapshot of the house per call (entities, rooms, local time), plus
// the wording helpers that turn timestamps into something a person would say.
import { isLamp, norm, type EntityView, type Home } from '../home.js';
import { intelConfig, type IntelConfig } from './config.js';

/** Tests pin the clock here; nothing else in src/intel calls Date.now(). */
export const clock = { now: (): number => Date.now() };

// ---------- local time ----------
const fmts = new Map<string, Intl.DateTimeFormat>();
function fmt(tz: string, key: string, opts: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const k = `${tz}|${key}`; let f = fmts.get(k);
  if (!f) { f = new Intl.DateTimeFormat('en-US', { timeZone: tz, ...opts }); fmts.set(k, f); }
  return f;
}
export function tzOf(home: Home): string {
  const tz = String(home.ha.config?.time_zone ?? '');
  try { if (tz) { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return tz; } } catch { /* unknown zone: fall through */ }
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
}
export interface Local { hour: number; minute: number; minuteOfDay: number; weekday: string; weekend: boolean; day: string }
export function localOf(ms: number, tz: string): Local {
  const p: Record<string, string> = {};
  for (const x of fmt(tz, 'parts', { hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'long' }).formatToParts(new Date(ms))) p[x.type] = x.value;
  const hour = Number(p.hour) % 24, minute = Number(p.minute);
  return { hour, minute, minuteOfDay: hour * 60 + minute, weekday: p.weekday!, weekend: p.weekday === 'Saturday' || p.weekday === 'Sunday', day: `${p.year}-${p.month}-${p.day}` };
}
export type PartOfDay = 'late_night' | 'early_morning' | 'morning' | 'afternoon' | 'evening';
export const partOfDay = (hour: number): PartOfDay => (hour < 5 ? 'late_night' : hour < 8 ? 'early_morning' : hour < 12 ? 'morning' : hour < 17 ? 'afternoon' : hour < 23 ? 'evening' : 'late_night');
export const fmtClock = (ms: number, tz: string) => fmt(tz, 'clock', { hour: 'numeric', minute: '2-digit' }).format(new Date(ms)).replace(/ /g, ' ');
export const fmtMinuteOfDay = (m: number) => { const h = Math.floor(((m % 1440) + 1440) % 1440 / 60), mm = Math.round(((m % 60) + 60) % 60); return `${h % 12 || 12}:${String(mm).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`; };
/** "3:45 AM" today, "yesterday 9:10 PM", "Dec 2, 5:48 PM", or just "Nov 28" once it is over a week old. */
export function fmtWhen(ms: number, now: number, tz: string): string {
  const d = localOf(ms, tz).day;
  if (d === localOf(now, tz).day) return fmtClock(ms, tz);
  if (d === localOf(now - 86_400_000, tz).day) return `yesterday ${fmtClock(ms, tz)}`;
  const date = fmt(tz, 'date', { month: 'short', day: 'numeric' }).format(new Date(ms));
  return now - ms > 7 * 86_400_000 ? date : `${date}, ${fmtClock(ms, tz)}`;
}
/** A span in words: "6 min", "3 h", "8 days". */
export function fmtSpan(ms: number): string {
  const m = Math.round(Math.max(0, ms) / 60_000);
  if (m < 1) return 'under a minute';
  if (m < 90) return `${m} min`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h} h`;
  return `${Math.round(h / 24)} days`;
}
export const list = (items: string[], max = 4): string => {
  const a = items.slice(0, max), more = items.length - a.length;
  if (more > 0) return `${a.join(', ')} and ${more} more`;
  return a.length <= 1 ? a.join('') : `${a.slice(0, -1).join(', ')} and ${a[a.length - 1]}`;
};
export const plural = (n: number, one: string, many = one + 's') => `${n} ${n === 1 ? one : many}`;

// ---------- the snapshot ----------
export interface Room { id: string; name: string; real: boolean; entities: EntityView[]; lamps: EntityView[] }
export interface Occupancy { known: boolean; occupied: boolean; since: number | null; sensors: EntityView[]; mode?: { entity_id: string; state: string } }
export interface Snap {
  home: Home; cfg: IntelConfig; now: number; tz: string; local: Local; part: PartOfDay; night: boolean;
  all: EntityView[]; byId: Map<string, EntityView>; rooms: Room[]; roomOf: Map<string, Room>;
  /** when Home Assistant last restarted, as far as the states show (many entities share that last_changed) */
  boot: number | null;
}

const INDICATOR = /\b(status led|led ring|indicator|backlight)\b/i;
/** A lamp a person thinks of as a light: not a group, not a strip segment, not a device's status LED. */
export const isRealLamp = (v: EntityView) => isLamp(v) && !INDICATOR.test(v.name);
export const ts = (v: { last_changed: string }) => Date.parse(v.last_changed) || 0;
/** Latest sign of life from an entity (last_reported when Home Assistant sends it, else last_updated). */
export function reported(home: Home, id: string): number {
  const s: any = home.ha.states.get(id); if (!s) return 0;
  return Math.max(Date.parse(s.last_reported ?? '') || 0, Date.parse(s.last_updated ?? '') || 0, Date.parse(s.last_changed ?? '') || 0);
}
export const objectId = (entityId: string) => entityId.slice(entityId.indexOf('.') + 1);
export const OCC_CLASSES = ['occupancy', 'presence', 'motion'];
export const isOccSensor = (v: EntityView) => v.domain === 'binary_sensor' && OCC_CLASSES.includes(String(v.attributes?.device_class)) && (v.state === 'on' || v.state === 'off') && !v.category;

function findBoot(all: EntityView[]): number | null {
  const buckets = new Map<number, number>();
  for (const v of all) { const t = ts(v); if (t) { const b = Math.floor(t / 60_000); buckets.set(b, (buckets.get(b) ?? 0) + 1); } }
  let best = 0, at = 0;
  for (const [b, n] of buckets) if (n > best) { best = n; at = b; }
  return best >= Math.max(8, all.length * 0.05) ? at * 60_000 : null;
}
/** When a state began, and whether that is only a lower bound (it has been so since the last restart at least). */
export function sinceOf(snap: Snap, v: { last_changed: string }): { ms: number; atLeast: boolean; text: string } {
  const ms = ts(v);
  const atLeast = snap.boot !== null && ms >= snap.boot - 60_000 && ms <= snap.boot + 180_000;
  return { ms, atLeast, text: `${atLeast ? 'at least ' : ''}${fmtWhen(ms, snap.now, snap.tz)}` };
}

function buildRooms(home: Home, all: EntityView[]): { rooms: Room[]; roomOf: Map<string, Room> } {
  const rooms: Room[] = [...home.ha.areas.values()].map((a) => ({ id: a.area_id, name: a.name, real: true, entities: [], lamps: [] }));
  const byId = new Map(rooms.map((r) => [r.id, r]));
  const roomOf = new Map<string, Room>();
  // names to look for inside entity names, longest first so "Spare Bedroom" wins over "Bedroom"
  const keys: { key: string; room: Room }[] = [];
  for (const a of home.ha.areas.values()) for (const n of [a.name, ...(a.aliases ?? [])]) { const k = norm(n); if (k.length >= 3) keys.push({ key: ` ${k} `, room: byId.get(a.area_id)! }); }
  keys.sort((x, y) => y.key.length - x.key.length);
  const byName = (text: string): Room | undefined => { const t = ` ${norm(text)} `; return keys.find((k) => t.includes(k.key))?.room; };
  for (const v of all) if (v.area_id && byId.has(v.area_id)) roomOf.set(v.entity_id, byId.get(v.area_id)!);
  // a light group named exactly like a room (a Hue room) says which lamps are in it
  for (const g of all) {
    if (g.domain !== 'light' || !Array.isArray(g.attributes?.entity_id)) continue;
    const room = roomOf.get(g.entity_id) ?? keys.find((k) => k.key === ` ${norm(g.name)} `)?.room;
    if (!room) continue;
    if (!roomOf.has(g.entity_id)) roomOf.set(g.entity_id, room);
    for (const m of g.attributes.entity_id as string[]) if (typeof m === 'string' && !roomOf.has(m)) roomOf.set(m, room);
  }
  // otherwise the name people gave it, then the entity id, usually says where it is
  for (const v of all) {
    if (roomOf.has(v.entity_id)) continue;
    const room = byName(v.name) ?? byName(objectId(v.entity_id));
    if (room) roomOf.set(v.entity_id, room);
  }
  for (const v of all) { const r = roomOf.get(v.entity_id); if (r) { r.entities.push(v); if (isRealLamp(v)) r.lamps.push(v); } }
  return { rooms: rooms.filter((r) => r.entities.length).sort((a, b) => a.name.localeCompare(b.name)), roomOf };
}

export function takeSnap(home: Home): Snap {
  const cfg = intelConfig();
  const now = clock.now();
  const tz = tzOf(home);
  const local = localOf(now, tz);
  const all = home.all();
  const { rooms, roomOf } = buildRooms(home, all);
  const [q0, q1] = cfg.quiet_hours;
  const night = q0 <= q1 ? local.hour >= q0 && local.hour < q1 : local.hour >= q0 || local.hour < q1;
  return { home, cfg, now, tz, local, part: partOfDay(local.hour), night, all, byId: new Map(all.map((v) => [v.entity_id, v])), rooms, roomOf, boot: findBoot(all) };
}

export function findRoom(snap: Snap, q: string): Room | null {
  const a = snap.home.findArea(q);
  if (a) return snap.rooms.find((r) => r.id === a.area_id) ?? null;
  const k = norm(q);
  return snap.rooms.find((r) => norm(r.name) === k) ?? null;
}

export function occupancyOf(snap: Snap, room: Room): Occupancy {
  const sensors = room.entities.filter(isOccSensor);
  const modeEnt = room.entities.find((v) => v.domain === 'input_select' && /\bmode\b/i.test(v.name) && Array.isArray(v.attributes?.options) && v.attributes.options.some((o: unknown) => /^empty$/i.test(String(o))));
  const mode = modeEnt ? { entity_id: modeEnt.entity_id, state: modeEnt.state } : undefined;
  if (!sensors.length) {
    if (!modeEnt) return { known: false, occupied: false, since: null, sensors };
    return { known: true, occupied: !/^empty$/i.test(modeEnt.state), since: ts(modeEnt), sensors, mode };
  }
  const on = sensors.filter((v) => v.state === 'on');
  // occupied since the earliest sensor still on; empty since the last one went off
  const since = on.length ? Math.min(...on.map(ts)) : Math.max(...sensors.map(ts));
  return { known: true, occupied: on.length > 0, since, sensors, mode };
}

export interface PersonView { entity_id: string; name: string; first: string; home: boolean; state: string; tracker: EntityView | null; lastReport: number }
export function peopleOf(snap: Snap): PersonView[] {
  return snap.all.filter((v) => v.domain === 'person').map((v) => {
    const src = String(v.attributes?.source ?? (Array.isArray(v.attributes?.device_trackers) ? v.attributes.device_trackers[0] : '') ?? '');
    const tracker = src ? snap.byId.get(src) ?? null : null;
    return { entity_id: v.entity_id, name: v.name, first: v.name.split(/\s+/)[0] || v.name, home: v.state === 'home', state: v.state, tracker, lastReport: Math.max(reported(snap.home, v.entity_id), tracker ? reported(snap.home, tracker.entity_id) : 0) };
  });
}
/** Sensors that say a person is in the house right now (true occupancy/presence, not a passing motion blip), freshest first. */
export function homeEvidence(snap: Snap): EntityView[] {
  return snap.all.filter((v) => isOccSensor(v) && v.state === 'on' && v.attributes.device_class !== 'motion' && !/\b(camera|doorbell|vehicle|animal)\b/i.test(v.name)).sort((a, b) => ts(b) - ts(a));
}

/** Plain switches a person would call "something left on": not a device's settings toggle and not security gear. */
const CONFIG_SWITCH = /\b(loudness|autoplay|crossfade|surround|night sound|speech enhancement|record|recording|push|email|ftp|infrared|enabled|led|auto[- ]?update|auto[- ]?off|detection|microphone|speaker|rtsp|siren|status|toggle|mute|wake|snooze|automation|privacy|child lock|power switch)\b/i;
export const isPlainSwitch = (v: EntityView) => v.domain === 'switch' && !v.category && !CONFIG_SWITCH.test(v.name);
export const OUTDOOR = /\b(front door|porch|outdoor|outside|exterior|perimeter|path|garden|yard|patio|landscape|driveway|deck|balcony|shed|firepit|floodlight)\b/i;
export const brightnessPct = (v: EntityView) => (typeof v.attributes?.brightness === 'number' ? Math.round((v.attributes.brightness / 255) * 100) : null);
