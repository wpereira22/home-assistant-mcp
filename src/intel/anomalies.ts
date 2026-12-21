// Anomaly flags: things in the house that a careful person would want to know about, each with a severity, a
// plain-words explanation, the evidence (entity ids, since when) and one concrete next step. Read-only.
import { recentWrites } from '../audit.js';
import { norm, type EntityView } from '../home.js';
import { globMatch } from './config.js';
import { OUTDOOR, fmtSpan, fmtWhen, homeEvidence, isRealLamp, list, objectId, occupancyOf, peopleOf, plural, reported, sinceOf, ts, type Snap } from './util.js';

export type Severity = 'high' | 'medium' | 'low';
export const KINDS = ['stale_presence', 'open', 'unresponsive', 'climate_gap', 'offline', 'lights_on_empty', 'low_battery', 'humidity', 'stuck_sensor', 'automations', 'updates'] as const;
export type Kind = (typeof KINDS)[number];
export interface Evidence { entity_id: string; name: string; state: string; since?: string; at_least?: boolean; note?: string }
export interface NextStep { say: string; tool?: string; args?: Record<string, unknown> }
export interface Anomaly {
  id: string; kind: Kind; severity: Severity; score: number; title: string; explanation: string;
  evidence: Evidence[]; since?: string; room?: string; next: NextStep;
}

const BASE: Record<Severity, number> = { high: 300, medium: 200, low: 100 };
const WEIGHT: Record<Kind, number> = { stale_presence: 60, open: 55, unresponsive: 50, climate_gap: 45, offline: 40, lights_on_empty: 35, low_battery: 30, humidity: 20, stuck_sensor: 15, automations: 10, updates: 5 };
const mk = (kind: Kind, key: string, severity: Severity, a: Omit<Anomaly, 'id' | 'kind' | 'severity' | 'score'>, bonus = 0): Anomaly => ({ id: `${kind}:${key}`, kind, severity, score: BASE[severity] + WEIGHT[kind] + bonus, ...a });
const ev = (snap: Snap, v: EntityView, note?: string): Evidence => { const s = sinceOf(snap, v); return { entity_id: v.entity_id, name: v.name, state: v.state, since: new Date(s.ms).toISOString(), ...(s.atLeast ? { at_least: true } : {}), ...(note ? { note } : {}) }; };
const num = (v: EntityView) => (v.state !== '' && !Number.isNaN(Number(v.state)) ? Number(v.state) : null);
const sinceWords = (snap: Snap, ms: number, atLeast: boolean) => `since ${atLeast ? 'at least ' : ''}${fmtWhen(ms, snap.now, snap.tz)}${atLeast ? ' (Home Assistant restarted then, so it may be longer)' : ''}`;

// ---------- devices offline ----------
const PRIMARY = new Set(['camera', 'lock', 'alarm_control_panel', 'climate', 'cover', 'media_player', 'light', 'vacuum', 'fan', 'water_heater', 'humidifier', 'siren', 'valve', 'lawn_mower', 'remote']);
const IMPORTANT = new Set(['camera', 'lock', 'alarm_control_panel', 'climate', 'cover', 'water_heater', 'valve']);
const STANDALONE = new Set(['camera', 'lock', 'alarm_control_panel', 'climate', 'media_player']);
const NOISE = new Set(['button', 'event', 'update', 'stt', 'tts', 'conversation', 'ai_task', 'image', 'notify', 'number', 'select', 'scene', 'script', 'automation', 'text', 'time', 'date', 'datetime', 'todo', 'calendar']);
const KIND_WORD: Record<string, string> = { camera: 'camera', lock: 'lock', alarm_control_panel: 'alarm panel', climate: 'thermostat', cover: 'cover', media_player: 'player', light: 'light', vacuum: 'vacuum', fan: 'fan', siren: 'siren', remote: 'remote' };
interface Group { name: string; anchor: EntityView | null; members: EntityView[]; dupOf?: EntityView }

function offline(snap: Snap): Anomaly[] {
  const minMs = snap.cfg.offline_min_minutes * 60_000;
  const down = snap.all.filter((v) => v.state === 'unavailable' && snap.now - ts(v) >= minMs);
  if (!down.length) return [];
  const used = new Set<string>(); const groups: Group[] = []; let singles = 0;
  const pickAnchor = (ms: EntityView[]) => ms.find((m) => IMPORTANT.has(m.domain)) ?? ms.find((m) => PRIMARY.has(m.domain)) ?? null;
  // 1) by device, when Home Assistant knows the device
  const byDevice = new Map<string, EntityView[]>();
  for (const v of snap.all) if (v.device_id) { const l = byDevice.get(v.device_id); if (l) l.push(v); else byDevice.set(v.device_id, [v]); }
  for (const ents of byDevice.values()) {
    const dn = ents.filter((e) => down.includes(e)); if (!dn.length) continue;
    if (ents.every((e) => e.state === 'unavailable')) { groups.push({ name: ents[0]!.device || dn[0]!.name, anchor: pickAnchor(dn), members: dn }); for (const e of dn) used.add(e.entity_id); continue; }
    for (const e of dn) { used.add(e.entity_id); if (PRIMARY.has(e.domain)) groups.push({ name: e.name, anchor: e, members: [e] }); else if (!NOISE.has(e.domain)) singles++; }
  }
  // 2) without a device: a dead camera, player or light is the anchor; its helper entities share its id or name
  const loose = down.filter((v) => !used.has(v.entity_id));
  for (const a of loose.filter((v) => PRIMARY.has(v.domain)).sort((x, y) => objectId(x.entity_id).length - objectId(y.entity_id).length)) {
    if (used.has(a.entity_id)) continue;
    used.add(a.entity_id);
    const obj = objectId(a.entity_id), nm = norm(a.name);
    const members = [a];
    for (const m of loose) {
      if (used.has(m.entity_id)) continue;
      const oid = objectId(m.entity_id);
      const idHit = oid === obj || oid.startsWith(obj + '_'), nameHit = norm(m.name).startsWith(nm + ' ');
      if (STANDALONE.has(m.domain) ? m.domain === a.domain && idHit && nameHit : idHit || nameHit) { members.push(m); used.add(m.entity_id); }
    }
    const dupOf = snap.all.find((o) => o.entity_id !== a.entity_id && o.domain === a.domain && o.state !== 'unavailable' && norm(o.name) === nm);
    groups.push({ name: a.name, anchor: a, members, dupOf });
  }
  // 3) what is left: sensors of small devices. A name prefix whose every entity is unavailable is a dead device.
  const prefixes = new Map<string, { total: number; down: number }>();
  for (const v of snap.all) {
    const w = norm(v.name).split(' ');
    for (let k = 1; k <= Math.min(4, w.length); k++) { const p = w.slice(0, k).join(' '); const s = prefixes.get(p) ?? { total: 0, down: 0 }; s.total++; if (v.state === 'unavailable') s.down++; prefixes.set(p, s); }
  }
  const roomWords = new Set(snap.rooms.map((r) => norm(r.name)));
  const minor = new Map<string, EntityView[]>();
  for (const v of loose) {
    if (used.has(v.entity_id) || NOISE.has(v.domain)) continue;
    const w = norm(v.name).split(' '); let key: string | null = null;
    for (let k = Math.min(4, w.length); k >= 1 && !key; k--) {
      const p = w.slice(0, k).join(' '); const s = prefixes.get(p);
      if (!s || s.total < 2 || s.total !== s.down) continue;
      // "iPad Floors Ascended/Descended" dead while the rest of "iPad" lives is two sensors of a working device, unless the shorter prefix is just a room name
      const parent = k > 1 ? w.slice(0, k - 1).join(' ') : ''; const ps = parent ? prefixes.get(parent) : undefined;
      if (ps && ps.total > ps.down && !roomWords.has(parent)) break;
      key = p;
    }
    if (!key) { singles++; continue; }
    const l = minor.get(key); if (l) l.push(v); else minor.set(key, [v]);
  }

  const out: Anomaly[] = [];
  const earliest = (ms: EntityView[]) => ms.reduce((a, b) => (ts(a) <= ts(b) ? a : b));
  for (const g of groups.filter((x) => !x.dupOf)) {
    const first = sinceOf(snap, earliest(g.members));
    const dom = g.anchor?.domain ?? '';
    const important = g.members.some((m) => IMPORTANT.has(m.domain));
    const word = KIND_WORD[dom] ?? 'device';
    // "Bedside Lamp is offline", not "Bedside Lamp light is offline"
    const said = dom === 'light' ? /\b(light|lights|lamp|bulb|strip|lightstrip|spot\w*|lantern|sconce|chandelier)\b/i : new RegExp(`\\b${word}\\b`, 'i');
    const title = `${g.name}${said.test(g.name) ? '' : ` ${word}`} is offline`;
    out.push(mk('offline', g.anchor?.entity_id ?? norm(g.name).replace(/ /g, '_'), important ? 'medium' : 'low', {
      title, since: new Date(first.ms).toISOString(), room: snap.roomOf.get((g.anchor ?? g.members[0]!).entity_id)?.name,
      explanation: `${g.name} has been unavailable ${sinceWords(snap, first.ms, first.atLeast)}${g.members.length > 1 ? `, together with ${plural(g.members.length - 1, 'related entity', 'related entities')}` : ''}. Commands to it will not do anything.`,
      evidence: g.members.slice(0, 8).map((m) => ev(snap, m)),
      next: { say: `Check the power and network of ${title.replace(/ is offline$/, '')}, then reload its integration in Home Assistant. If it is gone for good, remove it so it stops showing up.`, tool: 'ha_get_state', args: { entity: (g.anchor ?? g.members[0]!).entity_id, attributes: true } },
    }, Math.min(20, g.members.length)));
  }
  const dups = groups.filter((x) => x.dupOf);
  if (dups.length) out.push(mk('offline', 'duplicates', 'low', {
    title: `${plural(dups.length, 'dead duplicate entry', 'dead duplicate entries')}: ${list(dups.map((d) => d.name), 3)}`,
    explanation: `${dups.length === 1 ? 'This entity is' : 'These entities are'} unavailable while another entity with the same name works, so ${dups.length === 1 ? 'it looks like a leftover' : 'they look like leftovers'} from a re-added integration. ${dups.length === 1 ? 'It makes' : 'They make'} names ambiguous for voice and agents.`,
    evidence: dups.slice(0, 8).map((d) => ev(snap, d.anchor!, `working twin: ${d.dupOf!.entity_id}`)),
    next: { say: 'Delete or disable the dead entries in Home Assistant (Settings > Devices & services > Entities).', tool: 'ha_search', args: { query: dups[0]!.name, limit: 10 } },
  }));
  if (minor.size || singles) {
    // the device is named by the words its entities share ("Attic Probe"), not by one of its sensors
    const names = [...minor.entries()].map(([key, ms]) => ms[0]!.name.trim().split(/\s+/).slice(0, key.split(' ').length).join(' '));
    const flat = [...minor.values()].flat();
    out.push(mk('offline', 'other', 'low', {
      title: minor.size ? `${plural(minor.size, 'minor device')} not reporting: ${list(names, 3)}` : `${plural(singles, 'sensor')} unavailable on devices that otherwise work`,
      explanation: `${minor.size ? `${list(names, 6)} ${minor.size === 1 ? 'has' : 'have'} every entity unavailable. ` : ''}${singles ? `${plural(singles, 'more entity', 'more entities')} ${singles === 1 ? 'is' : 'are'} unavailable on devices that are otherwise working (usually sensors the device does not support or has switched off).` : ''}`.trim(),
      evidence: flat.slice(0, 8).map((m) => ev(snap, m)),
      next: { say: 'Nothing urgent. Disable the entities you do not need so they stop cluttering searches.', tool: 'ha_search', args: { query: '', state: 'unavailable', limit: 60 } },
    }));
  }
  return out;
}

// ---------- accepts commands, never responds ----------
/** Only real devices: a script or scene never reports a lasting change, so the same note about one means nothing. */
const PHYSICAL = new Set(['light', 'switch', 'fan', 'cover', 'lock', 'valve', 'siren', 'humidifier', 'media_player', 'climate', 'vacuum', 'water_heater']);
function unresponsive(snap: Snap): Anomaly[] {
  const notes = new Map<string, { count: number; first: number; last: number; actions: Set<string> }>();
  let writes: ReturnType<typeof recentWrites> = [];
  try { writes = recentWrites(snap.cfg.unresponsive_lookback_writes); } catch { return []; }
  for (const w of writes) {
    const m = w.result === 'ok' && typeof w.note === 'string' ? /^no state change observed for (.+)$/.exec(w.note) : null;
    if (!m) continue;
    const at = Date.parse(w.ts) || 0;
    for (const id of m[1]!.split(/,\s*/)) {
      const n = notes.get(id) ?? { count: 0, first: at, last: at, actions: new Set<string>() };
      n.count++; n.first = Math.min(n.first, at); n.last = Math.max(n.last, at); n.actions.add(w.action); notes.set(id, n);
    }
  }
  const hits: { v: EntityView; n: { count: number; first: number; last: number; actions: Set<string> }; idleDays: number }[] = [];
  for (const [id, n] of notes) {
    const v = snap.byId.get(id);
    // a state change after the first ignored command means it answered since: not unresponsive any more
    if (!v || !PHYSICAL.has(v.domain) || n.count < snap.cfg.unresponsive_min_notes || v.state === 'unavailable' || ts(v) > n.first) continue;
    hits.push({ v, n, idleDays: (snap.now - ts(v)) / 86_400_000 });
  }
  if (!hits.length) return [];
  hits.sort((a, b) => a.v.entity_id.localeCompare(b.v.entity_id));
  const siblings = snap.all.filter((v) => v.domain === hits[0]!.v.domain && (v.domain !== 'light' || isRealLamp(v)) && !hits.some((h) => h.v.entity_id === v.entity_id) && v.state !== 'unavailable');
  const lively = siblings.filter((v) => snap.now - ts(v) < 2 * 86_400_000).length;
  const stale = hits.some((h) => h.idleDays >= snap.cfg.unresponsive_stale_days);
  const strong = stale || hits.some((h) => h.n.count >= 2);
  const names = hits.map((h) => h.v.name);
  const oldest = hits.reduce((a, b) => (ts(a.v) <= ts(b.v) ? a : b));
  const first = sinceOf(snap, oldest.v);
  return [mk('unresponsive', hits.map((h) => h.v.entity_id).sort().join('+'), strong ? 'medium' : 'low', {
    title: `${list(names, 3)} ${hits.length === 1 ? 'accepts' : 'accept'} commands but never ${hits.length === 1 ? 'responds' : 'respond'}`,
    since: new Date(first.ms).toISOString(), room: snap.roomOf.get(hits[0]!.v.entity_id)?.name,
    explanation: `Home Assistant accepted ${plural(hits.reduce((a, h) => a + h.n.count, 0), 'command')} to ${list(names, 3)} without error, but the state never moved (last tried ${fmtWhen(Math.max(...hits.map((h) => h.n.last)), snap.now, snap.tz)}). ${hits.length === 1 ? 'Its' : 'Their'} last real change was ${first.atLeast ? 'at least ' : ''}${fmtSpan(snap.now - first.ms)} ago${siblings.length >= 3 ? `, while ${lively} of ${siblings.length} other ${hits[0]!.v.domain === 'light' ? 'lights' : hits[0]!.v.domain + ' entities'} changed in the last two days` : ''}. The device is most likely unpowered or out of range while its integration still lists it.`,
    evidence: hits.map((h) => {
      const status = snap.byId.get(`sensor.${objectId(h.v.entity_id)}_status`);
      return ev(snap, h.v, `${plural(h.n.count, 'ignored command')} (${[...h.n.actions].join(', ')}), first ${fmtWhen(h.n.first, snap.now, snap.tz)}${status ? `; ${status.entity_id} still says "${status.state}"` : ''}`);
    }),
    next: { say: `Check power and Wi-Fi at ${list(names, 3)}. Until ${hits.length === 1 ? 'it answers' : 'they answer'}, do not tell anyone a command to ${hits.length === 1 ? 'it' : 'them'} worked.`, tool: 'ha_history', args: { entity: hits.map((h) => h.v.entity_id), start: '14d' } },
  }, Math.min(20, hits.length * 5))];
}

// ---------- doors, windows, garage, gates, locks ----------
const OPENING = new Set(['door', 'window', 'garage_door', 'opening', 'garage', 'gate']);
function open(snap: Snap): Anomaly[] {
  const out: Anomaly[] = [];
  const nobodyHome = peopleOf(snap).length > 0 && !peopleOf(snap).some((p) => p.home) && !homeEvidence(snap).length;
  for (const v of snap.all) {
    const cls = String(v.attributes?.device_class ?? '');
    const sensorOpen = v.domain === 'binary_sensor' && OPENING.has(cls) && v.state === 'on';
    const lockOpen = (v.domain === 'lock' && v.state === 'unlocked') || (v.domain === 'binary_sensor' && cls === 'lock' && v.state === 'on');
    const coverOpen = v.domain === 'cover' && (OPENING.has(cls) || /\b(garage|gate)\b/i.test(`${v.name} ${v.entity_id}`)) && (v.state === 'open' || v.state === 'opening');
    if (!sensorOpen && !lockOpen && !coverOpen) continue;
    const s = sinceOf(snap, v); const mins = (snap.now - s.ms) / 60_000;
    if (mins < snap.cfg.open_minutes) continue;
    const big = lockOpen || coverOpen || /garage|gate/.test(cls) || /\b(garage|gate|front|back|entry)\b/i.test(v.name);
    const long = mins >= snap.cfg.open_high_minutes;
    const severity: Severity = big ? (long || nobodyHome || snap.night ? 'high' : 'medium') : long || nobodyHome ? 'medium' : 'low';
    const what = lockOpen ? 'unlocked' : 'open';
    out.push(mk('open', v.entity_id, severity, {
      title: `${v.name} has been ${what} for ${fmtSpan(snap.now - s.ms)}`, since: new Date(s.ms).toISOString(), room: snap.roomOf.get(v.entity_id)?.name,
      explanation: `${v.name} is ${what} ${sinceWords(snap, s.ms, s.atLeast)}${nobodyHome ? ', and nobody appears to be home' : snap.night ? ', and it is the middle of the night' : ''}.`,
      evidence: [ev(snap, v)],
      next: v.domain === 'lock' ? { say: `Lock ${v.name} (needs the person's clear yes).`, tool: 'ha_security', args: { entity: v.entity_id, action: 'lock' } }
        : v.domain === 'cover' ? { say: `Close ${v.name} (garage doors and gates need the person's clear yes).`, tool: 'ha_cover', args: { entity: v.entity_id, action: 'close' } }
        : { say: `Someone needs to close ${v.name} by hand; check it is not just a sensor that slipped.`, tool: 'ha_history', args: { entity: v.entity_id, start: '24h' } },
    }, Math.min(30, Math.round(mins / 10))));
  }
  return out;
}

// ---------- lights on in empty rooms ----------
function lightsOnEmpty(snap: Snap): Anomaly[] {
  const out: Anomaly[] = [];
  const need = (snap.night ? snap.cfg.empty_room_minutes_night : snap.cfg.empty_room_minutes) * 60_000;
  for (const room of snap.rooms) {
    if (OUTDOOR.test(room.name)) continue; // nobody stands in the yard at night, and the lights there are on a schedule
    const on = room.lamps.filter((l) => l.state === 'on' && !OUTDOOR.test(l.name)); if (!on.length) continue;
    const occ = occupancyOf(snap, room);
    if (!occ.known || occ.occupied || occ.since === null) continue;
    const empty = snap.now - occ.since; if (empty < need) continue;
    const longest = Math.max(...on.map((l) => snap.now - ts(l)));
    out.push(mk('lights_on_empty', room.id, snap.night || empty >= 60 * 60_000 ? 'medium' : 'low', {
      title: `${room.name}: ${plural(on.length, 'light')} on, room empty for ${fmtSpan(empty)}`, room: room.name, since: new Date(occ.since).toISOString(),
      explanation: `${room.name} has had nobody in it since ${fmtWhen(occ.since, snap.now, snap.tz)} according to ${list(occ.sensors.map((s) => s.name), 2) || occ.mode?.entity_id}, yet ${list(on.map((l) => l.name), 4)} ${on.length === 1 ? 'is' : 'are'} still on (the longest for ${fmtSpan(longest)})${snap.night ? '. It is the middle of the night' : ''}.`,
      evidence: [...occ.sensors.slice(0, 3).map((s) => ev(snap, s)), ...on.slice(0, 6).map((l) => ev(snap, l))],
      next: { say: `Turn the ${room.name} lights off, or ask for a plan ("everything off except ...").`, tool: 'ha_control', args: { entity: on.map((l) => l.entity_id), action: 'turn_off' } },
    }, Math.min(20, on.length * 2)));
  }
  return out;
}

// ---------- presence that stopped reporting ----------
function stalePresence(snap: Snap): Anomaly[] {
  const people = peopleOf(snap); if (!people.length) return [];
  const out: Anomaly[] = [];
  const evidence = homeEvidence(snap);
  const allAway = people.every((p) => !p.home);
  for (const p of people) {
    if (p.home) continue;
    const age = snap.now - p.lastReport;
    const stale = age >= snap.cfg.presence_stale_hours * 3_600_000;
    const contradiction = allAway && evidence.length > 0;
    if (!contradiction && age < snap.cfg.presence_silent_hours * 3_600_000) continue;
    const person = snap.byId.get(p.entity_id)!;
    const tr = p.tracker; const freshest = evidence[0];
    const first = p.first.toLowerCase().replace(/[^a-z0-9]/g, '');
    const mirrors = first.length >= 2 ? snap.all.filter((v) => ['input_select', 'sensor'].includes(v.domain) && new RegExp(`^${first}_(location|room|presence|status|state)$`).test(objectId(v.entity_id)) && /^(away|not.?home)$/i.test(v.state)) : [];
    // a sensor of the house's own that already noticed the contradiction is worth quoting
    const aware = first.length >= 2 ? snap.all.find((v) => v.domain === 'sensor' && new RegExp(`^${first}_(presence|status)$`).test(objectId(v.entity_id)) && /someone|occupied|but\b/i.test(v.state)) : undefined;
    const perm = tr ? snap.byId.get(`sensor.${objectId(tr.entity_id)}_location_permission`) : undefined;
    const permBad = perm && !/always/i.test(perm.state) && perm.state !== 'unavailable';
    const deps = snap.all.filter((v) => v.domain === 'automation' && /\b(arriv\w*|leav\w*|approach\w*|away)\b/i.test(v.name)).slice(0, 4);
    const away = p.state === 'not_home' ? 'Away' : p.state;
    const src = tr ? `${tr.name} (${tr.entity_id})` : p.entity_id;
    let title: string, explanation: string, severity: Severity;
    if (contradiction && stale) {
      severity = 'high';
      title = `Presence is stale: ${p.name} shows ${away}, but ${freshest!.name} says someone is home`;
      explanation = `${person.entity_id} says ${away}, but that comes from ${src}, which last reported ${fmtWhen(p.lastReport, snap.now, snap.tz)} (${fmtSpan(age)} ago). ${freshest!.name} has been on since ${fmtWhen(ts(freshest!), snap.now, snap.tz)} (${fmtSpan(snap.now - ts(freshest!))} ago), so the sensor is the fresher evidence: treat the house as occupied.${mirrors.length ? ` ${list(mirrors.map((m) => m.entity_id), 3)} repeat${mirrors.length === 1 ? 's' : ''} the stale value.` : ''}${aware ? ` The house's own ${aware.entity_id} already reads "${aware.state}".` : ''}${permBad ? ` Likely cause: ${perm!.entity_id} is "${perm!.state}", which stops background location updates.` : ''}`;
    } else if (contradiction) {
      severity = 'low';
      title = `Someone is home while ${people.length === 1 ? p.name + ' is' : 'everyone is'} marked ${away}`;
      explanation = `${freshest!.name} has been on since ${fmtWhen(ts(freshest!), snap.now, snap.tz)}, but ${person.entity_id} says ${away} and its tracker reported only ${fmtSpan(age)} ago, so the tracker looks healthy: this may be a guest, a pet, or a phone left elsewhere.`;
    } else {
      severity = 'low';
      title = `${p.name}'s location has not updated for ${fmtSpan(age)}`;
      explanation = `${src} last reported ${fmtWhen(p.lastReport, snap.now, snap.tz)}. ${person.entity_id} still says ${away}; nothing in the house contradicts it, but arrive and leave automations will not fire until the tracker reports again.${permBad ? ` ${perm!.entity_id} is "${perm!.state}".` : ''}`;
    }
    out.push(mk('stale_presence', p.entity_id, severity, {
      title, since: new Date(p.lastReport).toISOString(), explanation,
      evidence: [
        { ...ev(snap, person), note: `last report ${new Date(p.lastReport).toISOString()}` },
        ...(tr ? [ev(snap, tr, 'the tracker this person follows')] : []),
        ...(contradiction ? evidence.slice(0, 2).map((e) => ev(snap, e, 'fresher: says someone is home')) : []),
        ...mirrors.slice(0, 3).map((m) => ev(snap, m, 'derived from the stale tracker')),
        ...(aware && contradiction ? [ev(snap, aware, 'the house already noticed')] : []),
        ...(permBad ? [ev(snap, perm!, 'not "Always": background updates stop')] : []),
        ...deps.map((d) => ev(snap, d, `depends on presence; last ran ${d.attributes?.last_triggered ? fmtWhen(Date.parse(d.attributes.last_triggered), snap.now, snap.tz) : 'never'}`)),
      ],
      next: { say: `Open the Home Assistant app on the phone${permBad ? ' and set Location to "Always"' : ''} so it reports again; until then trust the room sensors, not ${person.entity_id}.`, tool: 'ha_get_state', args: { entity: [tr?.entity_id, perm?.entity_id].filter(Boolean).length ? [tr?.entity_id, perm?.entity_id].filter(Boolean) : p.entity_id, attributes: true } },
    }, Math.min(30, Math.round(age / 86_400_000) * 5)));
  }
  return out;
}

// ---------- batteries ----------
function lowBattery(snap: Snap): Anomaly[] {
  const low: { v: EntityView; pct: number | null }[] = [];
  for (const v of snap.all) {
    if (v.attributes?.device_class !== 'battery') continue;
    if (v.domain === 'sensor') { const n = num(v); if (n !== null && n <= snap.cfg.battery_low_pct && String(v.attributes?.unit_of_measurement ?? '%') === '%') low.push({ v, pct: n }); }
    else if (v.domain === 'binary_sensor' && v.state === 'on') low.push({ v, pct: null });
  }
  if (!low.length) return [];
  low.sort((a, b) => (a.pct ?? 0) - (b.pct ?? 0));
  const critical = low.filter((x) => x.pct !== null && x.pct <= snap.cfg.battery_critical_pct);
  const label = (x: { v: EntityView; pct: number | null }) => `${x.v.name.replace(/\s+battery( level)?$/i, '')}${x.pct !== null ? ` ${x.pct}%` : ''}`;
  return [mk('low_battery', 'all', critical.length ? 'medium' : 'low', {
    title: `${plural(low.length, 'battery', 'batteries')} low: ${list(low.map(label), 4)}`,
    explanation: `${critical.length ? `${list(critical.map(label), 3)} ${critical.length === 1 ? 'is' : 'are'} about to die; a dead switch or sensor fails silently. ` : ''}${low.length - critical.length ? `${plural(low.length - critical.length, 'battery', 'batteries')} at or under ${snap.cfg.battery_low_pct}%.` : ''}`.trim(),
    evidence: low.slice(0, 10).map((x) => ev(snap, x.v)),
    next: { say: `Replace the batter${low.length === 1 ? 'y' : 'ies'}: ${list(low.map(label), 6)}.`, tool: 'ha_get_state', args: { entity: low.slice(0, 10).map((x) => x.v.entity_id) } },
  }, critical.length * 5)];
}

// ---------- sensors that stopped moving ----------
const ENV = new Set(['temperature', 'humidity', 'illuminance', 'pressure', 'carbon_dioxide', 'pm25', 'power']);
function stuck(snap: Snap): Anomaly[] {
  const hits: { v: EntityView; last: number; why: string }[] = [];
  for (const v of snap.all) {
    const cls = String(v.attributes?.device_class ?? '');
    if (v.domain === 'sensor' && ENV.has(cls) && num(v) !== null) {
      const last = reported(snap.home, v.entity_id);
      if (snap.now - last >= snap.cfg.stuck_sensor_hours * 3_600_000) hits.push({ v, last, why: `no report for ${fmtSpan(snap.now - last)}` });
    } else if (v.domain === 'binary_sensor' && cls === 'motion' && v.state === 'on' && snap.now - ts(v) >= snap.cfg.stuck_motion_hours * 3_600_000) hits.push({ v, last: ts(v), why: `"on" for ${fmtSpan(snap.now - ts(v))}` });
  }
  if (!hits.length) return [];
  hits.sort((a, b) => a.last - b.last);
  return [mk('stuck_sensor', 'all', 'low', {
    title: `${plural(hits.length, 'sensor')} look stuck: ${list(hits.map((h) => h.v.name), 3)}`,
    explanation: `${list(hits.map((h) => `${h.v.name} (${h.why})`), 4)}. A working sensor of this kind reports many times a day, so automations that read ${hits.length === 1 ? 'it' : 'them'} are acting on old numbers.`,
    evidence: hits.slice(0, 8).map((h) => ev(snap, h.v, h.why)),
    next: { say: 'Check the battery and whether the device is still paired.', tool: 'ha_history', args: { entity: hits.slice(0, 5).map((h) => h.v.entity_id), start: '3d' } },
  })];
}

// ---------- updates ----------
function updates(snap: Snap): Anomaly[] {
  const up = snap.all.filter((v) => v.domain === 'update' && v.state === 'on' && !v.attributes?.in_progress && !(v.attributes?.skipped_version && v.attributes.skipped_version === v.attributes.latest_version));
  if (!up.length) return [];
  const core = up.filter((v) => /home assistant (core|operating system|supervisor)/i.test(`${v.name} ${v.attributes?.title ?? ''}`));
  const fw = up.filter((v) => v.attributes?.device_class === 'firmware');
  const ver = (v: EntityView) => `${v.name.replace(/\s+update$/i, '')} ${v.attributes?.installed_version ?? '?'} → ${v.attributes?.latest_version ?? '?'}`;
  const lead = [...core, ...fw, ...up.filter((v) => !core.includes(v) && !fw.includes(v))];
  return [mk('updates', 'all', 'low', {
    title: `${plural(up.length, 'update')} pending${core.length ? `, including ${list(core.map(ver), 2)}` : ''}`,
    explanation: `${core.length ? `System: ${list(core.map(ver), 3)}. ` : ''}${fw.length ? `Device firmware: ${list(fw.map(ver), 3)}. ` : ''}${up.length - core.length - fw.length ? `${plural(up.length - core.length - fw.length, 'add-on or card update')}.` : ''}`.trim(),
    evidence: lead.slice(0, 10).map((v) => ev(snap, v, ver(v))),
    next: { say: 'Install from Home Assistant (Settings > System > Updates) after a backup; update.install through this server needs the person\'s confirmation.', tool: 'ha_search', args: { query: '', domain: 'update', state: 'on', limit: 50 } },
  }, core.length ? 10 : 0)];
}

// ---------- automations worth a look ----------
function automations(snap: Snap): Anomaly[] {
  const autos = snap.all.filter((v) => v.domain === 'automation');
  const last = (v: EntityView) => (v.attributes?.last_triggered ? Date.parse(v.attributes.last_triggered) || 0 : 0);
  const disabled = autos.filter((v) => v.state === 'off');
  const never = autos.filter((v) => v.state === 'on' && !last(v) && snap.now - ts(v) >= snap.cfg.automation_never_days * 86_400_000);
  const idle = autos.filter((v) => v.state === 'on' && last(v) && snap.now - last(v) >= snap.cfg.automation_idle_days * 86_400_000);
  if (!disabled.length && !never.length && !idle.length) return [];
  const parts = [disabled.length ? `${disabled.length} disabled` : '', never.length ? `${never.length} enabled but never triggered` : '', idle.length ? `${idle.length} not triggered in ${snap.cfg.automation_idle_days}+ days` : ''].filter(Boolean);
  return [mk('automations', 'all', 'low', {
    title: `Automations worth a look: ${parts.join(', ')}`,
    explanation: `${disabled.length ? `Disabled: ${list(disabled.map((v) => v.name), 4)}. ` : ''}${never.length ? `Never ran: ${list(never.map((v) => v.name), 4)} (the trigger may never be reached). ` : ''}${idle.length ? `Long idle: ${list(idle.map((v) => `${v.name} (last ${fmtWhen(last(v), snap.now, snap.tz)})`), 3)}.` : ''}`.trim(),
    evidence: [
      ...disabled.slice(0, 8).map((v) => ev(snap, v, `disabled; last ran ${last(v) ? fmtWhen(last(v), snap.now, snap.tz) : 'never'}`)),
      ...never.slice(0, 6).map((v) => ev(snap, v, 'enabled, never triggered')),
      ...idle.slice(0, 4).map((v) => ev(snap, v, `enabled, last ran ${fmtWhen(last(v), snap.now, snap.tz)}`)),
    ],
    next: { say: 'Re-enable what you still want (ha_automation_control), read the ones that never fire (ha_get_automation), delete the dead ones.', tool: 'ha_list_automations', args: {} },
  })];
}

// ---------- climate ----------
function climateGap(snap: Snap): Anomaly[] {
  const out: Anomaly[] = [];
  for (const v of snap.all) {
    if (v.domain !== 'climate' || !['heat', 'cool', 'heat_cool', 'auto'].includes(v.state)) continue;
    const a = v.attributes ?? {}; const cur = Number(a.current_temperature);
    if (!Number.isFinite(cur)) continue;
    const unit = String(a.temperature_unit ?? snap.home.ha.config?.unit_system?.temperature ?? '°F');
    const g = snap.cfg.climate_gap_degrees / (/C/.test(unit) ? 1.8 : 1);
    let gap = 0, target = NaN, dir = '';
    if (Number.isFinite(Number(a.temperature)) && a.temperature !== null) {
      target = Number(a.temperature);
      if (v.state === 'heat' && target - cur >= g) { gap = target - cur; dir = 'colder'; }
      else if (v.state === 'cool' && cur - target >= g) { gap = cur - target; dir = 'warmer'; }
    } else if (Number.isFinite(Number(a.target_temp_low)) && Number.isFinite(Number(a.target_temp_high)) && a.target_temp_low !== null) {
      if (Number(a.target_temp_low) - cur >= g) { gap = Number(a.target_temp_low) - cur; target = Number(a.target_temp_low); dir = 'colder'; }
      else if (cur - Number(a.target_temp_high) >= g) { gap = cur - Number(a.target_temp_high); target = Number(a.target_temp_high); dir = 'warmer'; }
    }
    if (!gap) continue;
    const resting = a.hvac_action && ['idle', 'off', 'fan'].includes(String(a.hvac_action));
    out.push(mk('climate_gap', v.entity_id, gap >= 2 * g || resting ? 'high' : 'medium', {
      title: `${v.name}: ${Math.round(cur)}° inside, set to ${Math.round(target)}°`, since: v.last_changed,
      explanation: `It is ${Math.round(gap * 10) / 10}° ${dir} than the ${v.state} setpoint${a.hvac_action ? `, and the system reports "${a.hvac_action}"` : ''}. ${resting ? 'It is not running, which points at the equipment or a schedule hold rather than the weather.' : 'It may simply be catching up; if this lasts more than an hour the system is struggling.'}`,
      evidence: [ev(snap, v, `current ${cur}, target ${target}, action ${a.hvac_action ?? 'unknown'}`)],
      next: { say: `Look at the last 6 hours of ${v.name} to see whether it is closing the gap.`, tool: 'ha_history', args: { entity: v.entity_id, start: '6h' } },
    }, Math.min(20, Math.round(gap))));
  }
  return out;
}

function humidity(snap: Snap): Anomaly[] {
  const hi = snap.all.filter((v) => v.domain === 'sensor' && v.attributes?.device_class === 'humidity' && (num(v) ?? 0) >= snap.cfg.humidity_high_pct).sort((a, b) => Number(b.state) - Number(a.state));
  if (!hi.length) return [];
  const worst = Number(hi[0]!.state);
  return [mk('humidity', 'all', worst >= snap.cfg.humidity_high_pct + 10 ? 'medium' : 'low', {
    title: `High humidity: ${list(hi.map((v) => `${v.name.replace(/\s+humidity$/i, '')} ${Math.round(Number(v.state))}%`), 3)}`,
    explanation: `${list(hi.map((v) => `${v.name} reads ${Math.round(Number(v.state))}%`), 3)}. Above ${snap.cfg.humidity_high_pct}% for long invites mould; a dehumidifier or more airflow fixes it.`,
    evidence: hi.slice(0, 6).map((v) => ev(snap, v)), room: snap.roomOf.get(hi[0]!.entity_id)?.name,
    next: { say: 'Check the trend over the last few days before acting.', tool: 'ha_history', args: { entity: hi.slice(0, 4).map((v) => v.entity_id), start: '3d' } },
  }, Math.round(worst - snap.cfg.humidity_high_pct))];
}

/** Kinds that are about the whole house: a room's entity among the evidence does not make them that room's problem. */
const HOUSE_WIDE = new Set<Kind>(['stale_presence', 'updates', 'automations']);
const DETECTORS: Record<Kind, (snap: Snap) => Anomaly[]> = { stale_presence: stalePresence, open, unresponsive, climate_gap: climateGap, offline, lights_on_empty: lightsOnEmpty, low_battery: lowBattery, humidity, stuck_sensor: stuck, automations, updates };

export interface AnomalyReport { flags: Anomaly[]; total: number; by_severity: Record<Severity, number>; by_kind: Record<string, number> }
/** Every flag, ranked (most serious first). One detector failing never hides the others. */
export function findAnomalies(snap: Snap, opts: { kinds?: string[]; room?: string; min_severity?: Severity } = {}): AnomalyReport {
  let flags: Anomaly[] = [];
  for (const k of KINDS) {
    if (snap.cfg.ignore_kinds.includes(k) || (opts.kinds?.length && !opts.kinds.includes(k))) continue;
    try { flags.push(...DETECTORS[k](snap)); } catch { /* a detector bug must not take the briefing down */ }
  }
  if (snap.cfg.ignore_entities.length) {
    for (const f of flags) f.evidence = f.evidence.filter((e) => !globMatch(snap.cfg.ignore_entities, e.entity_id));
    flags = flags.filter((f) => f.evidence.length);
  }
  if (opts.room) { const want = norm(opts.room); flags = flags.filter((f) => (f.room && norm(f.room) === want) || !HOUSE_WIDE.has(f.kind) && f.evidence.some((e) => { const r = snap.roomOf.get(e.entity_id); return r && norm(r.name) === want; })); }
  if (opts.min_severity) { const min = BASE[opts.min_severity]; flags = flags.filter((f) => BASE[f.severity] >= min); }
  flags.sort((a, b) => b.score - a.score);
  const by_severity: Record<Severity, number> = { high: 0, medium: 0, low: 0 }; const by_kind: Record<string, number> = {};
  for (const f of flags) { by_severity[f.severity]++; by_kind[f.kind] = (by_kind[f.kind] ?? 0) + 1; }
  return { flags, total: flags.length, by_severity, by_kind };
}

export function anomalyText(rep: AnomalyReport, max: number): string {
  if (!rep.total) return 'Nothing unusual: no devices offline, nothing left open, presence and batteries look fine.';
  const head = `${plural(rep.total, 'thing')} worth attention (${(['high', 'medium', 'low'] as Severity[]).filter((s) => rep.by_severity[s]).map((s) => `${rep.by_severity[s]} ${s}`).join(', ')}).`;
  const shown = rep.flags.slice(0, max);
  const lines = shown.map((f, i) => `${i + 1}. [${f.severity}] ${f.title}\n   ${f.explanation}\n   Next: ${f.next.say}${f.next.tool ? ` → ${f.next.tool} ${JSON.stringify(f.next.args ?? {})}` : ''}`);
  const rest = rep.flags.slice(max);
  const tail = rest.length ? `\n+ ${rest.length} lower-ranked: ${rest.map((f) => f.title).slice(0, 6).join('; ')}${rest.length > 6 ? '; …' : ''}` : '';
  return `${head}\n${lines.join('\n')}${tail}`;
}
