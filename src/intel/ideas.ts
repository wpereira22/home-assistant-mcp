// Automation ideas as diffs. From the anomalies and the patterns, propose automations as complete Home Assistant YAML,
// each validated by Home Assistant itself and shown as a unified diff against what exists (a new one diffs against
// nothing). This module never saves anything: the answer hands the YAML to ha_automation_save, which previews and confirms.
import { automationIndex, checkShape, diffYaml, getAutomationConfig, normalize, toYaml, validateWithHa } from '../automations.js';
import type { Home } from '../home.js';
import type { Anomaly, AnomalyReport } from './anomalies.js';
import type { Suggestion } from './patterns.js';
import { clock, fmtMinuteOfDay, homeEvidence, isOccSensor, occupancyOf, peopleOf, plural, type Snap } from './util.js';

export interface Idea {
  id: string; title: string; why: string; from: string; config: Record<string, any>; yaml: string; diff: string;
  status: 'new' | 'changes_existing' | 'already_in_place'; valid: boolean; errors: string[]; similar_existing: string[];
  save_with: { tool: 'ha_automation_save'; args: Record<string, unknown> } | null;
}
interface Draft { id: string; title: string; why: string; from: string; config: Record<string, any>; touches: string[]; like?: RegExp }

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 40);
const notify = (title: string, message: string) => ({ action: 'persistent_notification.create', data: { title, message } });
const hhmm = (m: number) => `${String(Math.floor(m / 60) % 24).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}:00`;

/** A condition that means "somebody is home", from the freshest thing the house has to say about it. */
function someoneHome(snap: Snap, stale: boolean): Record<string, any>[] {
  const people = peopleOf(snap);
  if (people.length === 1 && !stale) return [{ condition: 'state', entity_id: people[0]!.entity_id, state: 'home' }];
  const house = snap.all.find((v) => isOccSensor(v) && v.attributes.device_class !== 'motion' && /\b(house|home)\b/i.test(v.name)) ?? (stale ? homeEvidence(snap)[0] : undefined);
  return house ? [{ condition: 'state', entity_id: house.entity_id, state: 'on' }] : [];
}

function fromAnomaly(snap: Snap, f: Anomaly, stale: boolean): Draft | null {
  const cfg = snap.cfg;
  switch (f.kind) {
    case 'lights_on_empty': {
      const room = snap.rooms.find((r) => r.name === f.room); if (!room) return null;
      const occ = occupancyOf(snap, room);
      const steady = occ.sensors.filter((s) => s.attributes.device_class !== 'motion');
      const sensors = (steady.length ? steady : occ.sensors).map((s) => s.entity_id); if (!sensors.length) return null;
      const lamps = room.lamps.map((l) => l.entity_id);
      const byArea = room.real && room.lamps.every((l) => l.area_id === room.id);
      const mins = Math.max(10, cfg.empty_room_minutes);
      return {
        id: `intel_lights_off_empty_${slug(room.id)}`, title: `${room.name}: lights off when empty`, from: f.id, touches: [...sensors, ...lamps], like: new RegExp(`${room.name}.*light|light.*${room.name}`, 'i'),
        why: `${f.title}. This turns the ${room.name} lights off once the room has been empty for ${mins} minutes, so it stops happening.`,
        config: {
          alias: `${room.name}: lights off when empty`, description: `Turn the ${room.name} lights off after ${mins} minutes with nobody there. Proposed by the Home Assistant MCP from: ${f.title}.`,
          triggers: [{ trigger: 'state', entity_id: sensors, to: 'off', for: { minutes: mins } }],
          conditions: sensors.length > 1 ? sensors.map((s) => ({ condition: 'state', entity_id: s, state: 'off' })) : [],
          actions: [{ action: 'light.turn_off', target: byArea ? { area_id: room.id } : { entity_id: lamps } }], mode: 'restart',
        },
      };
    }
    case 'low_battery': {
      const sensors = snap.all.filter((v) => v.domain === 'sensor' && v.attributes?.device_class === 'battery' && v.state !== '' && !Number.isNaN(Number(v.state)) && String(v.attributes?.unit_of_measurement ?? '%') === '%').map((v) => v.entity_id).slice(0, 40);
      if (!sensors.length) return null;
      return {
        id: 'intel_low_battery_alert', title: 'Tell me when a battery runs low', from: f.id, touches: sensors, like: /batter/i,
        why: `${f.title}. Nothing warned about these; this posts a notification in Home Assistant the moment any battery drops under ${cfg.battery_low_pct}%.`,
        config: {
          alias: 'Low battery alert', description: `Notify when any battery sensor drops below ${cfg.battery_low_pct}%. Proposed by the Home Assistant MCP from: ${f.title}.`,
          triggers: [{ trigger: 'numeric_state', entity_id: sensors, below: cfg.battery_low_pct }], conditions: [],
          actions: [notify('Low battery', '{{ trigger.to_state.name }} is at {{ trigger.to_state.state }}%.')], mode: 'queued',
        },
      };
    }
    case 'offline': {
      if (f.severity === 'low') return null;
      const id = f.evidence[0]?.entity_id; if (!id) return null;
      const also = snap.all.filter((v) => ['camera', 'lock', 'climate', 'alarm_control_panel'].includes(v.domain) && v.state !== 'unavailable').map((v) => v.entity_id);
      const watch = [...new Set([id, ...also])].slice(0, 30);
      return {
        id: 'intel_device_offline_alert', title: 'Tell me when a camera, lock or thermostat goes offline', from: f.id, touches: watch, like: /offline|unavailable/i,
        why: `${f.title}, and nobody was told. This posts a notification when one of the important devices has been unavailable for 30 minutes.`,
        config: {
          alias: 'Important device offline alert', description: `Notify when a camera, lock, thermostat or alarm panel stays unavailable for 30 minutes. Proposed by the Home Assistant MCP from: ${f.title}.`,
          triggers: [{ trigger: 'state', entity_id: watch, to: 'unavailable', for: { minutes: 30 } }], conditions: [],
          actions: [notify('Device offline', '{{ trigger.to_state.name }} has been unavailable for 30 minutes.')], mode: 'queued',
        },
      };
    }
    case 'open': {
      const v = snap.byId.get(f.evidence[0]?.entity_id ?? ''); if (!v) return null;
      const to = v.domain === 'lock' ? 'unlocked' : v.domain === 'cover' ? 'open' : 'on';
      return {
        id: `intel_left_open_${slug(v.entity_id)}`, title: `Tell me when ${v.name} is left ${to === 'unlocked' ? 'unlocked' : 'open'}`, from: f.id, touches: [v.entity_id], like: new RegExp(`${v.name}.*(open|unlock)`, 'i'),
        why: `${f.title}. This posts a notification when it has been ${to === 'unlocked' ? 'unlocked' : 'open'} for ${cfg.open_minutes} minutes. It only tells you: closing or locking stays a decision for a person.`,
        config: {
          alias: `${v.name} left ${to === 'unlocked' ? 'unlocked' : 'open'}`, description: `Notify when ${v.name} stays ${to} for ${cfg.open_minutes} minutes. Proposed by the Home Assistant MCP from: ${f.title}.`,
          triggers: [{ trigger: 'state', entity_id: v.entity_id, to, for: { minutes: cfg.open_minutes } }], conditions: [],
          actions: [notify(`${v.name} left ${to === 'unlocked' ? 'unlocked' : 'open'}`, `${v.name} has been ${to === 'unlocked' ? 'unlocked' : 'open'} for ${cfg.open_minutes} minutes.`)], mode: 'single',
        },
      };
    }
    case 'stale_presence': {
      const tracker = f.evidence.find((e) => e.entity_id.startsWith('device_tracker.'))?.entity_id; if (!tracker) return null;
      const hours = Math.max(24, cfg.presence_stale_hours);
      return {
        id: `intel_presence_stale_${slug(tracker)}`, title: 'Tell me when the phone stops reporting its location', from: f.id, touches: [tracker], like: /presence.*(stale|silent)|location.*(stale|report)/i,
        why: `${f.title}. Arrive and leave automations silently stop working when this happens; this posts a notification after ${hours} hours without a location report.`,
        config: {
          alias: 'Presence tracker went silent', description: `Notify when ${tracker} has not reported for ${hours} hours. Proposed by the Home Assistant MCP from: ${f.title}.`,
          triggers: [{ trigger: 'template', value_template: `{{ states.${tracker} is not none and (now() - states.${tracker}.last_updated).total_seconds() > ${hours * 3600} }}` }], conditions: [],
          actions: [notify('Presence tracking is stale', `{{ state_attr('${tracker}', 'friendly_name') or '${tracker}' }} has not reported its location for ${hours} hours. Open the Home Assistant app on the phone and check its location permission.`)], mode: 'single',
        },
      };
    }
    case 'humidity': {
      const ids = f.evidence.map((e) => e.entity_id).slice(0, 6);
      return {
        id: 'intel_high_humidity_alert', title: 'Tell me when humidity stays high', from: f.id, touches: ids, like: /humid/i,
        why: `${f.title}. This posts a notification when it stays above ${cfg.humidity_high_pct}% for two hours.`,
        config: {
          alias: 'High humidity alert', description: `Notify when humidity stays above ${cfg.humidity_high_pct}% for two hours. Proposed by the Home Assistant MCP from: ${f.title}.`,
          triggers: [{ trigger: 'numeric_state', entity_id: ids, above: cfg.humidity_high_pct, for: { hours: 2 } }], conditions: [],
          actions: [notify('High humidity', '{{ trigger.to_state.name }} has been at {{ trigger.to_state.state }}% for two hours.')], mode: 'queued',
        },
      };
    }
    default: return null;
  }
}

function actionsFor(snap: Snap, s: Suggestion): Record<string, any>[] {
  const groups = new Map<string, string[]>();
  for (const e of s.entities) {
    const d = e.entity_id.split('.')[0]!;
    const svc = e.action === 'turn_on' ? `${d}.turn_on` : e.action === 'turn_off' ? `${d}.turn_off` : e.action === 'activate' ? 'scene.turn_on' : e.action === 'run' ? 'script.turn_on' : null;
    if (!svc) continue;
    const l = groups.get(svc); if (l) l.push(e.entity_id); else groups.set(svc, [e.entity_id]);
  }
  return [...groups.entries()].map(([action, ids]) => ({ action, target: { entity_id: ids } }));
}
function fromSuggestion(snap: Snap, s: Suggestion, stale: boolean): Draft | null {
  if (s.confidence === 'low') return null;
  const actions = actionsFor(snap, s); if (!actions.length) return null;
  const touches = s.entities.map((e) => e.entity_id);
  const key = slug(`${touches.slice().sort()[0]!.split('.')[1]}_${touches.length}`);
  if (s.kind === 'time_habit' && s.at_minute !== undefined) {
    const at = hhmm(s.at_minute);
    return {
      id: `intel_habit_${at.slice(0, 5).replace(':', '')}_${key}`, title: `${fmtMinuteOfDay(s.at_minute)}${s.weekdays_only ? ' on weekdays' : ''}: do what you do by hand`, from: s.id, touches,
      why: `${s.title} (${s.evidence.occurrences} of ${s.evidence.of} ${s.evidence.unit}). This does it on a schedule, only when someone is home.`,
      config: {
        alias: `Habit: ${s.title.replace(/^Around /, '').slice(0, 80)}`, description: `Proposed by the Home Assistant MCP from a repeated manual pattern: ${s.why}`.slice(0, 400),
        triggers: [{ trigger: 'time', at }],
        conditions: [...(s.weekdays_only ? [{ condition: 'time', weekday: ['mon', 'tue', 'wed', 'thu', 'fri'] }] : []), ...someoneHome(snap, stale)],
        actions, mode: 'single',
      },
    };
  }
  if (s.kind === 'arrive' || s.kind === 'leave') {
    const people = peopleOf(snap);
    const house = snap.all.find((v) => isOccSensor(v) && v.attributes.device_class !== 'motion' && /\b(house|home)\b/i.test(v.name));
    const viaPerson = people.length > 0 && !stale;
    const src = viaPerson ? people.map((p) => p.entity_id) : house ? [house.entity_id] : null; if (!src) return null;
    const to = viaPerson ? (s.kind === 'arrive' ? 'home' : 'not_home') : s.kind === 'arrive' ? 'on' : 'off';
    return {
      id: `intel_${s.kind}_routine_${key}`, title: s.kind === 'arrive' ? 'Arrive routine from what you do after coming home' : 'Leave routine from what you do before going out', from: s.id, touches, like: s.kind === 'arrive' ? /arriv|welcome/i : /leav|away/i,
      why: `${s.title} (${s.evidence.detail}).${s.existing.length ? ` The house already has ${s.existing.join('; ')}: compare before saving a second one.` : ''}`,
      config: {
        alias: s.kind === 'arrive' ? 'Arrive home routine (from habit)' : 'Leave home routine (from habit)', description: `Proposed by the Home Assistant MCP from history: ${s.why}`.slice(0, 400),
        triggers: [{ trigger: 'state', entity_id: src, to }], conditions: [], actions, mode: 'single',
      },
    };
  }
  return null;
}

// existing automation configs, to spot one that already does the same thing (one REST read each, so cached)
const cfgCache = new WeakMap<Home, { at: number; list: { entity_id: string; id: string; alias: string; state: string; text: string }[] }>();
async function existingConfigs(home: Home): Promise<{ entity_id: string; id: string | null; alias: string; state: string; text: string }[]> {
  const idx = automationIndex(home.ha);
  const hit = cfgCache.get(home);
  if (hit && clock.now() - hit.at < 10 * 60_000) return [...hit.list, ...idx.filter((a) => !hit.list.some((l) => l.entity_id === a.entity_id)).map((a) => ({ ...a, text: '' }))];
  const withId = idx.filter((a) => a.id).slice(0, 150); const list: { entity_id: string; id: string; alias: string; state: string; text: string }[] = [];
  for (let i = 0; i < withId.length; i += 6) {
    const got = await Promise.all(withId.slice(i, i + 6).map(async (a) => { try { const c = await getAutomationConfig(home.ha, a.id!); return { entity_id: a.entity_id, id: a.id!, alias: a.alias, state: a.state, text: c ? JSON.stringify(c) : '' }; } catch { return { entity_id: a.entity_id, id: a.id!, alias: a.alias, state: a.state, text: '' }; } }));
    list.push(...got);
  }
  if (list.some((l) => l.text)) cfgCache.set(home, { at: clock.now(), list });
  return [...list, ...idx.filter((a) => !a.id).map((a) => ({ ...a, text: '' }))];
}

/** `fromAnomalies` false keeps the anomaly report only as context (is presence stale?) and drafts from the patterns alone. */
export async function buildIdeas(snap: Snap, rep: AnomalyReport, suggestions: Suggestion[], limit = 5, fromAnomalies = true): Promise<Idea[]> {
  const ha = snap.home.ha;
  const stale = rep.flags.some((f) => f.kind === 'stale_presence' && f.severity === 'high');
  const drafts: Draft[] = []; const seen = new Set<string>();
  for (const f of fromAnomalies ? rep.flags : []) { const d = fromAnomaly(snap, f, stale); if (d && !seen.has(d.id)) { seen.add(d.id); drafts.push(d); } }
  for (const s of suggestions) { const d = fromSuggestion(snap, s, stale); if (d && !seen.has(d.id)) { seen.add(d.id); drafts.push(d); } }
  if (!drafts.length) return [];
  const existing = await existingConfigs(snap.home).catch(() => [] as Awaited<ReturnType<typeof existingConfigs>>);
  const ideas: Idea[] = [];
  for (const d of drafts.slice(0, Math.max(1, limit))) {
    const config = normalize({ id: d.id, ...d.config });
    const errors = checkShape(config);
    if (!errors.length) errors.push(...(await validateWithHa(ha, config)));
    const yaml = toYaml(config);
    let before = ''; let prior: Record<string, any> | null = null;
    try { prior = await getAutomationConfig(ha, d.id); } catch { /* unreadable counts as absent: the diff then shows the whole thing */ }
    if (prior) before = toYaml(normalize(prior));
    const diff = diffYaml(before, yaml, String(config.alias));
    const similar = existing.filter((a) => a.id !== d.id && ((a.text && d.touches.filter((t) => a.text.includes(`"${t}"`)).length >= Math.min(2, d.touches.length)) || (d.like && d.like.test(a.alias))))
      .map((a) => `${a.entity_id} "${a.alias}"${a.state === 'off' ? ' (disabled: re-enabling it with ha_automation_control may be all that is needed)' : ''}`).slice(0, 4);
    const status: Idea['status'] = !prior ? 'new' : diff ? 'changes_existing' : 'already_in_place';
    ideas.push({
      id: d.id, title: d.title, why: d.why, from: d.from, config, yaml, diff, status, valid: !errors.length, errors, similar_existing: similar,
      save_with: errors.length || status === 'already_in_place' ? null : { tool: 'ha_automation_save', args: prior ? { automation: d.id, yaml } : { yaml } },
    });
  }
  return ideas;
}

export function ideasText(ideas: Idea[], note?: string | null): string {
  if (!ideas.length) return `No automation ideas right now: nothing in the anomalies or the history calls for one.${note ? ` (${note})` : ''}`;
  const out = [`${plural(ideas.length, 'automation idea')}. NOTHING IS SAVED: each is a draft with a diff. To keep one, show the person its diff and pass its yaml to ha_automation_save, which previews again and needs their yes.`];
  ideas.forEach((x, i) => {
    out.push(`${i + 1}. ${x.title} [${x.status.replace(/_/g, ' ')}; ${x.valid ? 'Home Assistant accepts it' : `INVALID, do not save: ${x.errors.join('; ')}`}]`, `   Why: ${x.why}`);
    if (x.similar_existing.length) out.push(`   Similar already in the house: ${x.similar_existing.join('; ')}`);
    out.push(x.diff ? x.diff : '   (identical to the automation that is already saved)');
    if (x.save_with) out.push(`   Save with: ha_automation_save ${JSON.stringify({ ...x.save_with.args, yaml: `<ideas[${i}].yaml>` })}`);
  });
  if (note) out.push(`Note: ${note}.`);
  return out.join('\n');
}
