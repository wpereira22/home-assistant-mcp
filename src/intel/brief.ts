// House status and room briefings in plain words: what is on, who is where, comfort, what is unusual, what probably
// needs doing. A short paragraph for the model, the same facts as data, and a card.
import type { Card, Row } from '../cards.js';
import { describe, type EntityView } from '../home.js';
import type { Deps } from '../toolkit.js';
import { findAnomalies, type Anomaly } from './anomalies.js';
import { OUTDOOR, brightnessPct, fmtSpan, fmtWhen, homeEvidence, isPlainSwitch, isRealLamp, list, occupancyOf, peopleOf, plural, ts, type Room, type Snap } from './util.js';

export type Flavour = 'now' | 'morning' | 'evening';
export const TEXT_BUDGET = 1300; // characters; a briefing is something you could read aloud in under a minute
const round = (n: number) => Math.round(n);
const numState = (v?: EntityView | null) => (v && v.state !== '' && !Number.isNaN(Number(v.state)) ? Number(v.state) : null);
const flagLine = (f: Anomaly) => f.title;

export function autoFlavour(snap: Snap): Flavour {
  return snap.local.hour >= 5 && snap.local.hour < 11 ? 'morning' : snap.local.hour >= 19 || snap.local.hour < 2 ? 'evening' : 'now';
}

/** Sentences in priority order; the lowest-priority ones are dropped first when the paragraph runs long. */
function fit(parts: { text: string; keep: number }[], budget = TEXT_BUDGET): string {
  const live = parts.filter((p) => p.text);
  const len = () => live.reduce((a, p) => a + p.text.length + 1, 0);
  while (len() > budget && live.length > 1) { let worst = 0; for (let i = 1; i < live.length; i++) if (live[i]!.keep <= live[worst]!.keep) worst = i; live.splice(worst, 1); }
  return live.map((p) => p.text).join(' ').slice(0, budget);
}

export interface Brief { text: string; data: Record<string, unknown>; card: Card }

export function homeBrief(snap: Snap, _deps: Deps = {}, flavour: Flavour = autoFlavour(snap)): Brief {
  const { now, tz } = snap;
  const people = peopleOf(snap);
  const evidence = homeEvidence(snap);
  const rep = findAnomalies(snap);
  const stale = rep.flags.find((f) => f.kind === 'stale_presence' && f.severity === 'high');
  const roomsOcc = snap.rooms.map((r) => ({ room: r, occ: occupancyOf(snap, r) }));
  const occupied = roomsOcc.filter((x) => x.occ.known && x.occ.occupied);

  // who is where
  const home = people.filter((p) => p.home), away = people.filter((p) => !p.home);
  let who: string;
  if (stale && evidence[0]) who = `Someone is home: ${evidence[0].name} has been on since ${fmtWhen(ts(evidence[0]), now, tz)}, even though ${away.map((p) => p.first).join(' and ')}'s phone still says away (it last reported ${fmtWhen(Math.max(...away.map((p) => p.lastReport)), now, tz)}).`;
  else if (home.length) who = `${list(home.map((p) => p.first))} ${home.length === 1 ? 'is' : 'are'} home${away.length ? `; ${list(away.map((p) => p.first))} ${away.length === 1 ? 'is' : 'are'} away` : ''}.`;
  else if (people.length) who = evidence.length ? `${list(people.map((p) => p.first))} ${people.length === 1 ? 'is' : 'are'} marked away, but ${evidence[0]!.name} says someone is in the house.` : `Nobody is home (${list(people.map((p) => p.first))} away).`;
  else who = evidence.length ? 'Someone is home.' : '';
  const where = occupied.length ? ` Occupied: ${list(occupied.map((x) => x.room.name), 4)}.` : '';

  // lights
  const lampsOn = snap.all.filter((v) => isRealLamp(v) && v.state === 'on');
  const perRoom = snap.rooms.map((r) => ({ name: r.name, on: r.lamps.filter((l) => l.state === 'on').length, total: r.lamps.length })).filter((r) => r.on).sort((a, b) => b.on - a.on);
  const roomless = lampsOn.filter((l) => !snap.roomOf.has(l.entity_id)).length;
  const emptyLit = roomsOcc.filter((x) => x.occ.known && !x.occ.occupied && !OUTDOOR.test(x.room.name) && x.room.lamps.some((l) => l.state === 'on' && !OUTDOOR.test(l.name))).map((x) => x.room.name);
  let lights = lampsOn.length ? `${plural(lampsOn.length, 'light')} ${lampsOn.length === 1 ? 'is' : 'are'} on${perRoom.length ? ` (${list(perRoom.map((r) => `${r.name} ${r.on}`), 5)}${roomless ? `, ${roomless} elsewhere` : ''})` : ''}` : 'All the lights are off';
  if (lampsOn.length && emptyLit.length) lights += `, including ${list(emptyLit, 3)} where nobody is`;
  lights += '.';

  // media and plain switches
  const playing = snap.all.filter((v) => v.domain === 'media_player' && v.state === 'playing');
  const switchesOn = snap.all.filter((v) => isPlainSwitch(v) && v.state === 'on');
  const media = playing.length ? `Playing: ${list(playing.map((v) => `${v.name}${v.attributes?.media_title ? ` (${String(v.attributes.media_title).slice(0, 40)})` : ''}`), 3)}.` : 'Nothing is playing.';
  const sw = switchesOn.length ? `Also on: ${list(switchesOn.map((v) => v.name), 4)}.` : '';

  // comfort
  const climate = snap.all.find((v) => v.domain === 'climate' && v.state !== 'unavailable');
  const weather = snap.all.find((v) => v.domain === 'weather' && v.state !== 'unavailable');
  const a = climate?.attributes ?? {};
  const inside = climate && a.current_temperature != null ? `Inside it is ${round(Number(a.current_temperature))}°${climate.state !== 'off' && a.temperature != null ? ` with the ${climate.state.replace('_', '/')} set to ${round(Number(a.temperature))}°` : climate.state === 'off' ? ' with the thermostat off' : ''}` : '';
  const outside = weather && weather.attributes?.temperature != null ? `outside ${round(Number(weather.attributes.temperature))}° and ${String(weather.state).replace(/-/g, ' ').replace('partlycloudy', 'partly cloudy')}` : '';
  const comfort = inside || outside ? `${[inside, outside].filter(Boolean).join('; ')}.`.replace(/^o/, 'O') : '';

  // what is unusual, what needs doing
  // the opening sentence already covers stale presence and the lights sentence covers lit empty rooms: do not say them twice
  const said = (f: Anomaly) => (f.kind === 'stale_presence' && !!stale) || (f.kind === 'lights_on_empty' && emptyLit.includes(f.room ?? ''));
  const top = rep.flags.filter((f) => !said(f)).slice(0, 3);
  const more = rep.total - top.length - rep.flags.filter(said).length;
  const unusual = top.length ? `Worth knowing: ${top.map(flagLine).join('; ')}.${more > 0 ? ` (${more} more in ha_anomalies.)` : ''}` : rep.total ? '' : 'Nothing looks out of place.';
  const todo: string[] = [];
  if (emptyLit.length) todo.push(`Turn off the lights in ${list(emptyLit, 4)}, where nobody is`);
  for (const f of rep.flags.filter((x) => x.severity !== 'low' && x.kind !== 'lights_on_empty').slice(0, 3 - todo.length)) todo.push(f.next.say.split(/(?<=[.!?;])\s/)[0]!.replace(/[.;]$/, ''));

  // flavour
  const extra: string[] = [];
  const lists = snap.all.filter((v) => v.domain === 'todo' && (numState(v) ?? 0) > 0);
  if (flavour === 'morning') {
    const overnight = lampsOn.filter((l) => fmtWhen(ts(l), now, tz).startsWith('yesterday') || now - ts(l) > 18 * 3_600_000);
    if (overnight.length) extra.push(`${plural(overnight.length, 'light')} stayed on overnight.`);
    if (lists.length) extra.push(`${list(lists.map((l) => `${plural(Number(l.state), 'item')} on ${l.name}`), 2)}.`);
    const cal = snap.all.find((v) => v.domain === 'calendar' && v.attributes?.message && v.attributes?.start_time);
    if (cal) extra.push(`Next on the calendar: ${String(cal.attributes.message).slice(0, 60)} (${String(cal.attributes.start_time).slice(0, 16)}).`);
  }
  if (flavour === 'evening') {
    const sec = snap.all.filter((v) => v.domain === 'lock' || (v.domain === 'cover' && /garage|gate/i.test(`${v.attributes?.device_class ?? ''} ${v.name}`)) || v.domain === 'alarm_control_panel').filter((v) => v.state !== 'unavailable');
    if (sec.length) extra.push(`Security: ${list(sec.map((v) => `${v.name} ${v.state.replace(/_/g, ' ')}`), 4)}.`);
    const nights = snap.all.filter((v) => v.domain === 'script' && v.state !== 'unavailable' && /\b(good ?night|goodnight|bedtime|lights? off)\b/i.test(`${v.name} ${v.entity_id.replace(/[._]/g, ' ')}`) && !/\b(cancel|stop)\b/i.test(v.name));
    const night = nights.find((v) => /good ?night|goodnight/i.test(`${v.name} ${v.entity_id}`)) ?? nights[0]; // the same one a bedtime plan would run
    extra.push(night ? `For bed, the house has its own routine (${night.entity_id}); ask for a bedtime plan with ha_plan.` : 'For bed, ha_plan with intent "bedtime" previews what would be switched off.');
  }

  const hello = flavour === 'morning' ? 'Good morning. ' : flavour === 'evening' ? 'Good evening. ' : '';
  const text = fit([
    { text: `${hello}${snap.local.weekday} ${fmtWhen(now, now, tz)}. ${who}${where}`.trim(), keep: 10 },
    { text: lights, keep: 9 }, { text: comfort, keep: 7 }, { text: unusual, keep: 8 },
    { text: todo.length ? `Probably needs doing: ${todo.join('; ')}.` : '', keep: 6 },
    { text: media, keep: 4 }, { text: sw, keep: 3 }, { text: extra.join(' '), keep: 5 },
  ]);

  const rows: Row[] = [
    ...perRoom.slice(0, 8).map((r) => ({ label: r.name, value: `${r.on}/${r.total} lights`, on: true, sub: occupied.some((o) => o.room.name === r.name) ? 'occupied' : emptyLit.includes(r.name) ? 'empty' : '' })),
    ...rep.flags.slice(0, 5).map((f) => ({ label: f.title.slice(0, 80), value: f.severity, tone: f.severity === 'high' ? 'danger' as const : f.severity === 'medium' ? 'warn' as const : 'info' as const })),
  ];
  return {
    text,
    data: {
      scope: 'home', flavour, at: new Date(now).toISOString(), local_time: `${snap.local.weekday} ${fmtWhen(now, now, tz)}`, part_of_day: snap.part,
      people: people.map((p) => ({ entity_id: p.entity_id, name: p.name, state: p.state, last_report: p.lastReport ? new Date(p.lastReport).toISOString() : null, trusted: !stale })),
      someone_home: home.length > 0 || evidence.length > 0, presence_evidence: evidence.slice(0, 3).map((e) => e.entity_id),
      occupied_rooms: occupied.map((x) => x.room.name),
      lights: { on: lampsOn.length, rooms: perRoom, in_empty_rooms: emptyLit },
      playing: playing.map((v) => ({ entity_id: v.entity_id, name: v.name, title: v.attributes?.media_title ?? null })),
      switches_on: switchesOn.map((v) => v.entity_id).slice(0, 20),
      climate: climate ? { entity_id: climate.entity_id, mode: climate.state, current: a.current_temperature ?? null, target: a.temperature ?? null, action: a.hvac_action ?? null } : null,
      weather: weather ? { state: weather.state, temperature: weather.attributes?.temperature ?? null } : null,
      anomalies: { total: rep.total, by_severity: rep.by_severity, top: rep.flags.slice(0, 5).map((f) => ({ id: f.id, kind: f.kind, severity: f.severity, title: f.title, next: f.next })) },
      needs_doing: todo,
    },
    card: { kind: 'overview', title: flavour === 'morning' ? 'Good morning' : flavour === 'evening' ? 'This evening' : 'House status', subtitle: `${plural(lampsOn.length, 'light')} on · ${rep.total ? plural(rep.total, 'flag') : 'all clear'}`, tone: rep.by_severity.high ? 'danger' : rep.by_severity.medium ? 'warn' : 'ok', chips: [...occupied.map((x) => x.room.name), ...(inside ? [`${round(Number(a.current_temperature))}° inside`] : [])].slice(0, 4), rows, footer: 'ha_anomalies for the full list' },
  };
}

export function roomBrief(snap: Snap, room: Room, _deps: Deps = {}): Brief {
  const { now, tz } = snap;
  const occ = occupancyOf(snap, room);
  const on = room.lamps.filter((l) => l.state === 'on');
  const rep = findAnomalies(snap, { room: room.name });
  const sensor = (cls: string) => room.entities.find((v) => v.domain === 'sensor' && v.attributes?.device_class === cls && numState(v) !== null);
  const temp = sensor('temperature'), hum = sensor('humidity'), lux = sensor('illuminance');
  const media = room.entities.filter((v) => v.domain === 'media_player' && v.state !== 'unavailable' && !v.category);
  const playing = media.filter((v) => v.state === 'playing');
  const switches = room.entities.filter((v) => isPlainSwitch(v) && v.state === 'on');
  const scenes = room.entities.filter((v) => v.domain === 'scene');
  const presence = !occ.known ? 'No presence sensor here, so I cannot tell whether anyone is in it.'
    : occ.occupied ? `Someone is here (since ${fmtWhen(occ.since!, now, tz)}).` : `Empty for ${fmtSpan(now - occ.since!)} (since ${fmtWhen(occ.since!, now, tz)}).`;
  const lights = !room.lamps.length ? 'No lights are assigned to this room.' : on.length ? `${on.length} of ${plural(room.lamps.length, 'light')} ${on.length === 1 ? 'is' : 'are'} on: ${list(on.map((l) => `${l.name}${brightnessPct(l) !== null ? ` ${brightnessPct(l)}%` : ''}`), 5)}.` : `All ${plural(room.lamps.length, 'light')} are off.`;
  const comfort = temp || hum || lux ? `${[temp ? `${Math.round(Number(temp.state) * 10) / 10}${temp.attributes?.unit_of_measurement ?? '°'}` : '', hum ? `${round(Number(hum.state))}% humidity` : '', lux ? `${round(Number(lux.state))} lx` : ''].filter(Boolean).join(', ')}.` : '';
  const text = fit([
    { text: `${room.name}, ${fmtWhen(now, now, tz)}. ${presence}`, keep: 10 }, { text: lights, keep: 9 }, { text: comfort, keep: 7 },
    { text: playing.length ? `Playing: ${list(playing.map((v) => `${v.name}${v.attributes?.media_title ? ` (${String(v.attributes.media_title).slice(0, 40)})` : ''}`), 2)}.` : media.length ? 'Nothing is playing.' : '', keep: 5 },
    { text: switches.length ? `Also on: ${list(switches.map((v) => v.name), 3)}.` : '', keep: 4 },
    { text: rep.total ? `Worth knowing: ${rep.flags.slice(0, 3).map(flagLine).join('; ')}.` : '', keep: 8 },
    { text: scenes.length ? `Scenes for this room: ${list(scenes.map((s) => s.name.replace(new RegExp(`^${room.name}\\s+`, 'i'), '')), 5)} (ha_run).` : '', keep: 3 },
  ]);
  const rows: Row[] = [
    ...room.lamps.slice(0, 12).map((l) => ({ label: l.name, value: describe(l), on: l.state === 'on', entity_id: l.entity_id })),
    ...rep.flags.slice(0, 3).map((f) => ({ label: f.title.slice(0, 80), value: f.severity, tone: f.severity === 'high' ? 'danger' as const : f.severity === 'medium' ? 'warn' as const : 'info' as const })),
  ];
  return {
    text,
    data: {
      scope: 'room', room: { id: room.id, name: room.name }, at: new Date(now).toISOString(),
      occupancy: { known: occ.known, occupied: occ.known ? occ.occupied : null, since: occ.since ? new Date(occ.since).toISOString() : null, sensors: occ.sensors.map((s) => s.entity_id), mode: occ.mode ?? null },
      lights: { on: on.map((l) => ({ entity_id: l.entity_id, name: l.name, brightness_pct: brightnessPct(l) })), total: room.lamps.length },
      temperature: temp ? Number(temp.state) : null, humidity: hum ? Number(hum.state) : null, illuminance: lux ? Number(lux.state) : null,
      playing: playing.map((v) => v.entity_id), switches_on: switches.map((v) => v.entity_id), scenes: scenes.map((s) => s.entity_id).slice(0, 30),
      anomalies: rep.flags.slice(0, 5).map((f) => ({ id: f.id, kind: f.kind, severity: f.severity, title: f.title, next: f.next })),
    },
    card: { kind: 'overview', title: room.name, subtitle: `${on.length}/${room.lamps.length} lights${occ.known ? (occ.occupied ? ' · occupied' : ' · empty') : ''}`, tone: rep.by_severity.high ? 'danger' : rep.by_severity.medium ? 'warn' : 'ok', chips: [comfort.replace(/\.$/, '')].filter(Boolean), rows },
  };
}
