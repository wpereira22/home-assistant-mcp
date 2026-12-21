// Scene and routine suggestions from history: repeated manual patterns in the logbook (the same things at about the
// same time on several days, things always switched together, what happens after arriving or before leaving).
// The logbook call is slow on a real Home Assistant, so the range is bounded, the result cached, and a thin or failed
// history degrades to "not enough data" instead of an error.
import { domainOf, type EntityView, type Home } from '../home.js';
import { clock, fmtClock, fmtMinuteOfDay, isOccSensor, isPlainSwitch, isRealLamp, list, localOf, plural, type Snap } from './util.js';

export interface Ev { t: number; id: string; to: string; manual: boolean }
export interface HistoryLoad { events: Ev[]; from: number; to: number; days: number; cached: boolean; entities: number; note?: string }
export interface SuggestStep { entity: string; action: string }
export interface Suggestion {
  id: string; kind: 'time_habit' | 'together' | 'arrive' | 'leave'; title: string; why: string; confidence: 'low' | 'medium' | 'high';
  evidence: { occurrences: number; of: number; unit: string; days: string[]; times: string[]; detail: string };
  entities: { entity_id: string; name: string; action: string }[];
  /** minutes after local midnight for time habits */
  at_minute?: number; weekdays_only?: boolean; existing: string[];
  try_with: { tool: 'ha_plan'; args: { steps: SuggestStep[] } };
  make_permanent: string;
}
export interface SuggestReport { suggestions: Suggestion[]; quality: { days_requested: number; days_with_data: number; events: number; manual_events: number; arrivals: number; leaves: number; cached: boolean; note: string | null } }

const HOUSE_OCC = /\b(house|home)\b/i;
const isHouseSensor = (v: EntityView) => isOccSensor(v) && v.attributes.device_class !== 'motion' && HOUSE_OCC.test(v.name);

/** Entities whose history can show a habit, most telling first, capped so the logbook query stays cheap. */
export function historyCandidates(snap: Snap): string[] {
  const pick = (f: (v: EntityView) => boolean) => snap.all.filter((v) => v.state !== 'unavailable' && f(v)).map((v) => v.entity_id);
  const ids = [
    ...pick((v) => v.domain === 'person'), ...pick(isHouseSensor), ...pick(isRealLamp), ...pick((v) => v.domain === 'scene'),
    ...pick((v) => v.domain === 'script'), ...pick(isPlainSwitch), ...pick((v) => v.domain === 'input_boolean'), ...pick((v) => v.domain === 'media_player' && !v.category),
  ];
  return [...new Set(ids)].slice(0, snap.cfg.history_max_entities);
}

function toEvent(e: any): Ev | null {
  const id = e?.entity_id; const t = Date.parse(e?.when);
  if (typeof id !== 'string' || !t) return null;
  const d = domainOf(id); const st = e.state !== undefined && e.state !== null ? String(e.state) : ''; const msg = String(e.message ?? '');
  let to: string | null = null;
  if (st === 'unavailable' || st === 'unknown') return null;
  if (d === 'scene') to = 'activated';
  else if (d === 'script') to = st === 'on' || /start/i.test(msg) ? 'run' : null;
  else if (d === 'person') to = st === 'home' ? 'home' : st ? 'away' : null;
  else if (d === 'media_player') to = st === 'playing' ? 'play' : null;
  else if (st === 'on' || st === 'off') to = st;
  else if (/turned on/i.test(msg)) to = 'on';
  else if (/turned off/i.test(msg)) to = 'off';
  if (!to) return null;
  // anything an automation did is not a habit of the person
  const auto = e.context_event_type === 'automation_triggered' || e.context_domain === 'automation' || String(e.context_entity_id ?? '').startsWith('automation.');
  return { t, id, to, manual: !auto };
}

const cache = new WeakMap<Home, Map<number, { at: number; load?: HistoryLoad; inflight?: Promise<HistoryLoad> }>>();
/** The logbook for the candidate entities over the last `days`, reduced to events. Cached per home and range; never throws. */
export async function loadHistory(snap: Snap, days = snap.cfg.history_days, refresh = false): Promise<HistoryLoad> {
  const d = Math.min(14, Math.max(1, Math.round(days)));
  let per = cache.get(snap.home); if (!per) { per = new Map(); cache.set(snap.home, per); }
  const hit = per.get(d);
  const ttl = snap.cfg.history_cache_minutes * 60_000;
  if (!refresh && hit?.load && clock.now() - hit.at < ttl) return { ...hit.load, cached: true };
  if (hit?.inflight) return hit.inflight;
  const ids = historyCandidates(snap);
  const to = snap.now, from = to - d * 86_400_000;
  const run = (async (): Promise<HistoryLoad> => {
    if (!ids.length) return { events: [], from, to, days: d, cached: false, entities: 0, note: 'no lights, scenes or switches to look at' };
    try {
      const r = await snap.home.ha.rest('GET', `/api/logbook/${encodeURIComponent(new Date(from).toISOString())}?end_time=${encodeURIComponent(new Date(to).toISOString())}&entity=${encodeURIComponent(ids.join(','))}`, undefined, { timeoutMs: 30000 });
      if (!r.ok || !Array.isArray(r.json)) return { events: [], from, to, days: d, cached: false, entities: ids.length, note: `Home Assistant's logbook did not answer (HTTP ${r.status}); suggestions need the recorder and logbook integrations` };
      const want = new Set(ids); const events: Ev[] = []; const lastTo = new Map<string, string>();
      for (const raw of (r.json as any[]).slice(-20000)) {
        const e = toEvent(raw); if (!e || !want.has(e.id) || e.t < from || e.t > to + 60_000) continue;
        if (!['scene', 'script'].includes(domainOf(e.id)) && lastTo.get(e.id) === e.to) continue; // repeated reports of the same state
        lastTo.set(e.id, e.to); events.push(e);
      }
      events.sort((a, b) => a.t - b.t);
      return { events, from, to, days: d, cached: false, entities: ids.length };
    } catch (e) {
      return { events: [], from, to, days: d, cached: false, entities: ids.length, note: `history is not reachable right now (${String((e as Error)?.message ?? e).slice(0, 120)})` };
    }
  })();
  per.set(d, { at: clock.now(), inflight: run });
  const load = await run;
  // a failed read is not cached: the next call tries again
  if (load.note && !load.events.length) per.delete(d); else per.set(d, { at: clock.now(), load });
  return load;
}

const ACTION: Record<string, string> = { on: 'turn_on', off: 'turn_off', activated: 'activate', run: 'run', play: 'play' };
const VERB: Record<string, string> = { on: 'turn on', off: 'turn off', activated: 'activate', run: 'run', play: 'start playing on' };
const key = (e: { id: string; to: string }) => `${e.id}|${e.to}`;
const unkey = (k: string) => { const i = k.lastIndexOf('|'); return { id: k.slice(0, i), to: k.slice(i + 1) }; };
const median = (a: number[]) => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]!; };

/** Lamps that together are (nearly) a whole room read better as "the Kitchen lights". */
function nameSet(snap: Snap, ids: string[]): string {
  const rest = new Set(ids); const parts: string[] = [];
  for (const room of snap.rooms) {
    const lamps = room.lamps.map((l) => l.entity_id); if (lamps.length < 2) continue;
    const inSet = lamps.filter((l) => rest.has(l));
    if (inSet.length >= Math.max(2, Math.ceil(lamps.length * 0.8))) { parts.push(`the ${room.name} lights`); for (const l of inSet) rest.delete(l); }
  }
  for (const id of rest) parts.push(snap.byId.get(id)?.name ?? id);
  return list(parts, 4);
}
const steps = (items: { id: string; to: string }[]): SuggestStep[] => items.filter((x) => x.to !== 'play').map((x) => ({ entity: x.id, action: ACTION[x.to]! }));
const ents = (snap: Snap, items: { id: string; to: string }[]) => items.map((x) => ({ entity_id: x.id, name: snap.byId.get(x.id)?.name ?? x.id, action: ACTION[x.to]! }));
const existingLike = (snap: Snap, re: RegExp) => snap.all.filter((v) => ['automation', 'script', 'scene'].includes(v.domain) && re.test(v.name)).map((v) => `${v.entity_id} (${v.name}${v.domain === 'automation' && v.state === 'off' ? ', disabled' : ''})`).slice(0, 4);

/** Pure pattern mining over events (exported for tests). */
export function mine(snap: Snap, load: HistoryLoad): SuggestReport {
  const { tz, cfg } = snap;
  const events = load.events;
  const manual = events.filter((e) => e.manual && !['person', 'binary_sensor'].includes(domainOf(e.id)));
  const dayOf = (t: number) => localOf(t, tz).day;
  const allDays = [...new Set(events.map((e) => dayOf(e.t)))].sort();
  const out: Suggestion[] = [];

  // ---- the same thing at about the same time on several days ----
  const byKey = new Map<string, { day: string; m: number; t: number }[]>();
  for (const e of manual) { if (e.to === 'play') continue; const l = localOf(e.t, tz); const a = byKey.get(key(e)); const p = { day: l.day, m: l.minuteOfDay, t: e.t }; if (a) a.push(p); else byKey.set(key(e), [p]); }
  const habits: { k: string; center: number; days: Map<string, number> }[] = [];
  for (const [k, pts] of byKey) {
    pts.sort((a, b) => a.m - b.m);
    const wrap = [...pts, ...pts.map((p) => ({ ...p, m: p.m + 1440 }))]; // a habit around midnight spans the day boundary
    let best = new Map<string, number>(), bestSpan = Infinity;
    for (let i = 0; i < pts.length; i++) {
      const days = new Map<string, number>(); let j = i;
      while (j < i + pts.length && wrap[j]!.m - wrap[i]!.m <= cfg.pattern_window_minutes) { if (!days.has(wrap[j]!.day)) days.set(wrap[j]!.day, wrap[j]!.m); j++; }
      const span = Math.max(...days.values()) - wrap[i]!.m;
      if (days.size > best.size || (days.size === best.size && span < bestSpan)) { best = days; bestSpan = span; }
    }
    if (best.size >= cfg.pattern_min_days && best.size >= allDays.length * 0.5) habits.push({ k, center: median([...best.values()]) % 1440, days: best });
  }
  habits.sort((a, b) => a.center - b.center);
  const groups: (typeof habits)[] = [];
  for (const h of habits) {
    const g = groups.find((grp) => unkey(grp[0]!.k).to === unkey(h.k).to && Math.abs(grp[0]!.center - h.center) <= 20 && [...h.days.keys()].filter((d) => grp[0]!.days.has(d)).length >= Math.min(h.days.size, grp[0]!.days.size) * 0.6);
    if (g) g.push(h); else groups.push([h]);
  }
  for (const g of groups) {
    const items = g.map((h) => unkey(h.k)); const to = items[0]!.to;
    const days = [...new Set(g.flatMap((h) => [...h.days.keys()]))].sort();
    const center = median(g.map((h) => h.center));
    const weekdaysOnly = days.every((d) => !localOf(Date.parse(`${d}T12:00:00Z`), 'UTC').weekend) && allDays.some((d) => localOf(Date.parse(`${d}T12:00:00Z`), 'UTC').weekend);
    const n = Math.max(...g.map((h) => h.days.size)); const ratio = n / Math.max(1, allDays.length);
    const names = nameSet(snap, items.map((x) => x.id));
    out.push({
      id: `time:${to}:${Math.round(center)}:${items.map((x) => x.id).sort()[0]}`, kind: 'time_habit', at_minute: Math.round(center), weekdays_only: weekdaysOnly || undefined,
      title: `Around ${fmtMinuteOfDay(center)}${weekdaysOnly ? ' on weekdays' : ''} you ${VERB[to]} ${names}`,
      why: `Done by hand on ${n} of the last ${plural(allDays.length, 'day')} with history, always within ${cfg.pattern_window_minutes} minutes of ${fmtMinuteOfDay(center)}. A schedule (or a scene, when it is several lights) would do it for you.`,
      confidence: ratio >= 0.8 && n >= 5 ? 'high' : ratio >= 0.6 ? 'medium' : 'low',
      evidence: { occurrences: n, of: allDays.length, unit: 'days', days, times: [...g[0]!.days.entries()].sort().map(([d, m]) => `${d} ${fmtMinuteOfDay(m)}`), detail: `${plural(items.length, 'entity', 'entities')} follow this pattern` },
      entities: ents(snap, items), existing: [], try_with: { tool: 'ha_plan', args: { steps: steps(items) } },
      make_permanent: 'ha_automation_ideas with focus "patterns" drafts the automation as YAML with a diff; nothing is saved until the person approves it in ha_automation_save.',
    });
  }

  // ---- things always done together ----
  const gest = manual.filter((e) => ['light', 'switch', 'input_boolean'].includes(domainOf(e.id)) && (e.to === 'on' || e.to === 'off'));
  const bursts: Set<string>[] = []; let cur: Set<string> = new Set(); let startT = 0, lastT = 0;
  for (const e of gest) {
    if (cur.size && (e.t - lastT > cfg.together_seconds * 1000 || e.t - startT > 180_000)) { bursts.push(cur); cur = new Set(); }
    if (!cur.size) startT = e.t;
    cur.add(key(e)); lastT = e.t;
  }
  if (cur.size) bursts.push(cur);
  const single = new Map<string, number>(); const pair = new Map<string, number>();
  for (const b of bursts) {
    const ks = [...b].sort(); for (const k of ks) single.set(k, (single.get(k) ?? 0) + 1);
    for (let i = 0; i < ks.length; i++) for (let j = i + 1; j < ks.length; j++) { const p = `${ks[i]}\u0001${ks[j]}`; pair.set(p, (pair.get(p) ?? 0) + 1); }
  }
  const parent = new Map<string, string>(); const root = (k: string): string => { const p = parent.get(k) ?? k; if (p === k) return k; const r = root(p); parent.set(k, r); return r; };
  for (const [p, n] of pair) {
    const [a, b] = p.split('\u0001') as [string, string];
    if (unkey(a).to !== unkey(b).to || n < cfg.pattern_min_days || n < Math.max(single.get(a)!, single.get(b)!) * 0.7) continue;
    parent.set(root(a), root(b));
  }
  const comps = new Map<string, string[]>();
  for (const k of new Set([...parent.keys(), ...parent.values()])) { const r = root(k); const l = comps.get(r); if (l) l.push(k); else comps.set(r, [k]); }
  for (const members of comps.values()) {
    if (members.length < 2) continue;
    const items = members.map(unkey); const ids = items.map((x) => x.id);
    // every lamp of one room moving together is just the room switch, not a discovery
    const rooms = new Set(ids.map((id) => snap.roomOf.get(id)?.id ?? `none:${id}`));
    if (rooms.size === 1) { const room = snap.roomOf.get(ids[0]!); if (room && ids.length >= room.lamps.length * 0.8) continue; }
    const hits = bursts.filter((b) => members.every((m) => b.has(m))).length || Math.min(...members.map((m) => single.get(m) ?? 0));
    const to = items[0]!.to;
    out.push({
      id: `together:${to}:${ids.sort().join('+')}`.slice(0, 200), kind: 'together',
      title: `${nameSet(snap, ids)} are switched ${to} together`,
      why: `These ${ids.length} were switched ${to} within ${cfg.together_seconds} seconds of each other ${plural(hits, 'time')} in the last ${plural(allDays.length, 'day')}, across ${plural(rooms.size, 'room')}. One scene would replace ${ids.length} taps.`,
      confidence: hits >= 6 ? 'high' : hits >= 4 ? 'medium' : 'low',
      evidence: { occurrences: hits, of: bursts.length, unit: 'gestures', days: [], times: [], detail: `seen together in ${hits} of ${bursts.length} manual gestures` },
      entities: ents(snap, items), existing: [], try_with: { tool: 'ha_plan', args: { steps: steps(items) } },
      make_permanent: 'Create a scene with these entities in Home Assistant (Settings > Automations & scenes > Scenes), or ask ha_automation_ideas for a trigger that sets them.',
    });
  }

  // ---- after arriving, before leaving ----
  const personEv = events.filter((e) => domainOf(e.id) === 'person');
  const houseIds = new Set(snap.all.filter(isHouseSensor).map((v) => v.entity_id));
  const houseEv = events.filter((e) => houseIds.has(e.id));
  const arrivals = (personEv.some((e) => e.to === 'home') ? personEv.filter((e) => e.to === 'home') : houseEv.filter((e) => e.to === 'on')).map((e) => e.t);
  const leaves = (personEv.some((e) => e.to === 'away') ? personEv.filter((e) => e.to === 'away') : houseEv.filter((e) => e.to === 'off')).map((e) => e.t);
  const win = cfg.arrive_window_minutes * 60_000;
  const around = (kind: 'arrive' | 'leave', times: number[]) => {
    if (times.length < 2) return;
    const counts = new Map<string, number>();
    for (const t of times) {
      const seen = new Set<string>();
      for (const e of manual) { const inWin = kind === 'arrive' ? e.t > t - 60_000 && e.t <= t + win : e.t >= t - win && e.t <= t + 120_000; if (inWin) seen.add(key(e)); }
      for (const k of seen) counts.set(k, (counts.get(k) ?? 0) + 1);
    }
    const need = Math.max(2, Math.ceil(times.length * 0.5));
    const keep = [...counts.entries()].filter(([, n]) => n >= need).sort((a, b) => b[1] - a[1]).slice(0, 8);
    if (!keep.length) return;
    const items = keep.map(([k]) => unkey(k));
    const ratio = keep[0]![1] / times.length;
    const existing = existingLike(snap, kind === 'arrive' ? /\b(arriv\w*|welcome|coming home)\b/i : /\b(leav\w*|away|goodbye)\b/i);
    out.push({
      id: `${kind}:${items.map((x) => `${x.id}:${x.to}`).sort().join('+')}`.slice(0, 200), kind,
      title: kind === 'arrive' ? `After arriving you usually ${list(items.map((x) => `${VERB[x.to]} ${snap.byId.get(x.id)?.name ?? x.id}`), 3)}` : `Before leaving you usually ${list(items.map((x) => `${VERB[x.to]} ${snap.byId.get(x.id)?.name ?? x.id}`), 3)}`,
      why: `${plural(times.length, kind === 'arrive' ? 'arrival' : 'departure')} in the last ${plural(allDays.length, 'day')}; within ${cfg.arrive_window_minutes} minutes ${kind === 'arrive' ? 'after' : 'before'}: ${keep.map(([k, n]) => `${snap.byId.get(unkey(k).id)?.name ?? unkey(k).id} ${unkey(k).to} ${n}/${times.length}`).join(', ')}. ${existing.length ? `The house already has ${existing.join('; ')}: extend that rather than adding a second routine.` : `An ${kind === 'arrive' ? 'arrive' : 'leave'} routine could do this for you.`}`,
      confidence: times.length >= 5 && ratio >= 0.8 ? 'high' : times.length >= 3 && ratio >= 0.6 ? 'medium' : 'low',
      evidence: { occurrences: keep[0]![1], of: times.length, unit: kind === 'arrive' ? 'arrivals' : 'departures', days: [...new Set(times.map(dayOf))].sort(), times: times.map((t) => `${dayOf(t)} ${fmtClock(t, tz)}`), detail: keep.map(([k, n]) => `${k.replace('|', ' → ')}: ${n}/${times.length}`).join('; ') },
      entities: ents(snap, items), existing, try_with: { tool: 'ha_plan', args: { steps: steps(items) } },
      make_permanent: 'ha_automation_ideas with focus "patterns" drafts it as an automation with a diff; nothing is saved without the person\'s yes in ha_automation_save.',
    });
  };
  around('arrive', arrivals); around('leave', leaves);

  const rank = { high: 3, medium: 2, low: 1 };
  out.sort((a, b) => rank[b.confidence] - rank[a.confidence] || b.evidence.occurrences - a.evidence.occurrences);
  let note: string | null = load.note ?? null;
  if (!note && !events.length) note = `no history for these entities in the last ${plural(load.days, 'day')}: the recorder may be new or exclude them`;
  else if (!note && allDays.length < cfg.pattern_min_days) note = `only ${plural(allDays.length, 'day')} of history so far; a habit needs ${cfg.pattern_min_days}. Try again in a few days`;
  else if (!note && !arrivals.length && !leaves.length) note = 'no arrivals or departures were recorded in this range (if presence tracking is stale, see ha_anomalies), so there is nothing to base arrive and leave routines on';
  return { suggestions: out, quality: { days_requested: load.days, days_with_data: allDays.length, events: events.length, manual_events: manual.length, arrivals: arrivals.length, leaves: leaves.length, cached: load.cached, note } };
}

export function suggestText(rep: SuggestReport): string {
  const q = rep.quality;
  const head = rep.suggestions.length
    ? `${plural(rep.suggestions.length, 'suggestion')} from ${plural(q.days_with_data, 'day')} of history (${q.manual_events} manual changes, ${plural(q.arrivals, 'arrival')}).${q.note ? ` Note: ${q.note}.` : ''}`
    : `No repeated manual patterns found${q.note ? `: ${q.note}` : ` in ${plural(q.days_with_data, 'day')} of history (${q.manual_events} manual changes)`}.`;
  const lines = rep.suggestions.slice(0, 8).map((s, i) => `${i + 1}. [${s.confidence}] ${s.title}\n   ${s.why}\n   Evidence: ${s.evidence.occurrences} of ${s.evidence.of} ${s.evidence.unit}${s.evidence.times.length ? ` (${s.evidence.times.slice(0, 5).join(', ')}${s.evidence.times.length > 5 ? ', …' : ''})` : ''}\n   Try it once: ha_plan ${JSON.stringify(s.try_with.args)}`);
  return [head, ...lines, rep.suggestions.length ? 'Nothing here changes anything. To keep one, ask ha_automation_ideas (focus "patterns") for the YAML and diff.' : ''].filter(Boolean).join('\n');
}
