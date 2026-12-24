// All tools. Reads answer from the live cache; every write goes through executeAction (safety, confirm, rate limit, audit).
import { z } from 'zod';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { McpServer } from '@modelcontextprotocol/server';
import { LIMITS, VERSION } from './config.js';
import { Limiter } from './ratelimit.js';
import { currentCtx } from './context.js';
import { audit, assertAuditWritable, findWrite, newWriteId, recentWrites } from './audit.js';
import { checkConfirmToken, deniedByPolicy, issueConfirmToken, spendConfirmToken } from './safety.js';
import { executeAction, executeBatch, matchesSnapshot, restorePlan, snapshotOf, verdictFor, writeGate, type ActionRequest, type ActionResult } from './actions.js';
import { describe, domainOf, isLamp, isOn, oneLine, type EntityView, type Home, type TargetSpec } from './home.js';
import { getHistory, getLogbook, getStatistics, parseWhen } from './history.js';
import { automationIndex, backupAutomation, checkShape, deleteAutomationConfig, diffYaml, getAutomationConfig, namesIn, newAutomationId, readsTrigger, reviewAutomation, normalize, parseConfig, saveAutomationConfig, toYaml, validateWithHa } from './automations.js';
import { DANGER, RO, WR, confirmShape, entityRef, makeTool } from './toolkit.js';
import { actionOut, clip, entityData, entityLine, entityRow, fail, failTarget, failWith, groupedRows, out, trimAttrs, type Card, type Row, type Stat } from './cards.js';
import { matchOption, registerMoreTools, scrub, wrongKind } from './tools-more.js';

const cameraLimiter = new Limiter(LIMITS.camera);
const CONTROL_DOMAINS = ['light', 'switch', 'fan', 'input_boolean', 'media_player', 'humidifier', 'climate', 'cover', 'remote', 'group', 'scene', 'script', 'automation', 'vacuum', 'water_heater', 'siren'];
const KIND_LABEL: Record<string, string> = { light: 'Lights', switch: 'Switches', fan: 'Fans', media_player: 'Speakers and TVs', climate: 'Climate', cover: 'Blinds and doors', lock: 'Locks', vacuum: 'Vacuums', humidifier: 'Climate' };
const COLOUR_MODES = ['rgb', 'rgbw', 'rgbww', 'xy', 'hs'];
/** Whites people ask for by name, as colour temperatures. */
const WHITES: Record<string, number> = { 'warm white': 2700, 'soft white': 3000, 'cool white': 5000, daylight: 6500, 'neutral white': 4000, candlelight: 2000, candle: 2000, 'bright white': 4500, white: 4000 };
const COMMON_COLOURS = ['red', 'orange', 'yellow', 'green', 'teal', 'cyan', 'blue', 'purple', 'magenta', 'pink', 'lime', 'turquoise', 'violet', 'indigo', 'gold', 'coral', 'salmon', 'lavender'];
/** The CSS3 colour names Home Assistant accepts as color_name. */
const CSS_COLOURS = new Set('aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue blueviolet brown burlywood cadetblue chartreuse chocolate coral cornflowerblue cornsilk crimson cyan darkblue darkcyan darkgoldenrod darkgray darkgreen darkgrey darkkhaki darkmagenta darkolivegreen darkorange darkorchid darkred darksalmon darkseagreen darkslateblue darkslategray darkslategrey darkturquoise darkviolet deeppink deepskyblue dimgray dimgrey dodgerblue firebrick floralwhite forestgreen fuchsia gainsboro ghostwhite gold goldenrod gray green greenyellow grey honeydew hotpink indianred indigo ivory khaki lavender lavenderblush lawngreen lemonchiffon lightblue lightcoral lightcyan lightgoldenrodyellow lightgray lightgreen lightgrey lightpink lightsalmon lightseagreen lightskyblue lightslategray lightslategrey lightsteelblue lightyellow lime limegreen linen magenta maroon mediumaquamarine mediumblue mediumorchid mediumpurple mediumseagreen mediumslateblue mediumspringgreen mediumturquoise mediumvioletred midnightblue mintcream mistyrose moccasin navajowhite navy navyblue oldlace olive olivedrab orange orangered orchid palegoldenrod palegreen paleturquoise palevioletred papayawhip peachpuff peru pink plum powderblue purple red rosybrown royalblue saddlebrown salmon sandybrown seagreen seashell sienna silver skyblue slateblue slategray slategrey snow springgreen steelblue tan teal thistle tomato turquoise violet wheat whitesmoke yellow yellowgreen'.split(' '));
function colourByName(name: string): { kelvin?: number; css?: string } | undefined {
  const n = name.toLowerCase().replace(/[^a-z ]/g, ' ').replace(/\s+/g, ' ').trim();
  if (WHITES[n] !== undefined) return { kelvin: WHITES[n] };
  const glued = n.replace(/ /g, '');
  return CSS_COLOURS.has(glued) ? { css: glued } : undefined;
}
const toCandidates = (views: EntityView[]) => views.slice(0, 8).map((v) => ({ entity_id: v.entity_id, name: v.name, area: v.area, state: v.state, score: 0, domain: v.domain }));

export function registerTools(server: McpServer, home: Home): string[] {
  const names: string[] = [];
  const ha = home.ha;
  const tool = makeTool(server, home, names);
  const resolve = (t: TargetSpec, domains?: string[]) => home.resolveTarget(t, { domains });
  const noArea = (q: string) => { const names = [...ha.areas.values()].map((x) => x.name).sort(); return failWith('area_not_found', `No area matches "${q}". Areas: ${names.join(', ')}. Repeat with one of them.`, { valid_options: names }); };
  const act = (tool: string, domain: string, service: string, entities: EntityView[], data: Record<string, any>, c: { confirm?: boolean; confirm_token?: string; dry_run?: boolean }, extra: { returnResponse?: boolean; settleMs?: number } = {}) =>
    executeAction(home, { tool, domain, service, entities, data, confirm: c.confirm, confirm_token: c.confirm_token, dry_run: c.dry_run, ...extra });

  // ============================== reads ==============================
  tool('ha_overview', {
    title: 'Home overview',
    description: 'Every device in the house or in one room, as a list with current state. No arguments: lights on per area, what is playing, climate, who is home. With "area": every device in that room. Use it when you need the entities themselves, to pick targets or to learn an unfamiliar house. To tell a person how things are use ha_brief; for problems ha_anomalies; for one device ha_get_state; to resolve a spoken name ha_search. Examples: {} ; {area:"Kitchen"}.',
    input: z.object({ area: z.string().max(80).optional().describe('Area name for a room-level view, e.g. "Kitchen", "living room".') }),
    annotations: RO,
  }, ({ area }) => {
    if (area) {
      const a = home.findArea(area); if (!a) return noArea(area);
      const ents = home.all({ area_id: a.area_id }).filter((v) => !v.category);
      const by = new Map<string, EntityView[]>(); for (const v of ents) { const l = by.get(v.domain); if (l) l.push(v); else by.set(v.domain, [v]); }
      const order = ['light', 'switch', 'media_player', 'climate', 'cover', 'fan', 'lock', 'binary_sensor', 'sensor', 'camera'];
      const doms = [...by.keys()].sort((x, y) => (order.indexOf(x) + 99) % 99 - (order.indexOf(y) + 99) % 99 || x.localeCompare(y));
      const lines = [`${a.name}: ${ents.length} entities`];
      for (const d of doms) { lines.push(`[${d}]`); for (const v of by.get(d)!.slice(0, 40)) lines.push(`  ${v.entity_id} | ${v.name} | ${describe(v)}`); if (by.get(d)!.length > 40) lines.push(`  … ${by.get(d)!.length - 40} more`); }
      const shown = ents.filter((v) => KIND_LABEL[v.domain] || (['sensor', 'binary_sensor'].includes(v.domain) && ['temperature', 'humidity', 'motion', 'occupancy', 'door', 'window'].includes(v.attributes?.device_class)));
      const lampsOn = ents.filter((v) => isLamp(v) && v.state === 'on').length, lamps = ents.filter(isLamp).length;
      return out(lines.join('\n'), { area: a, entities: ents.map((v) => entityData(v)) }, { kind: 'entities', title: a.name, subtitle: `${lamps ? `${lampsOn}/${lamps} lights on · ` : ''}${ents.length} entities`,
        rows: shown.sort((x, y) => (order.indexOf(x.domain) + 99) % 99 - (order.indexOf(y.domain) + 99) % 99 || x.name.localeCompare(y.name)).slice(0, 50).map((v) => ({ ...entityRow(v), sub: v.entity_id, group: KIND_LABEL[v.domain] ?? 'Sensors' })), empty: 'Nothing in this area yet.' });
    }
    const ov = buildOverview(home);
    return out(ov.text, ov.data, ov.card);
  });

  tool('ha_search', {
    title: 'Find entities',
    description: 'Turn what a person said into entity ids, or list entities by filter. Understands typos, plurals and room + kind ("kitchn lights", "the tv", "desk lamp one"). An empty query lists everything matching the filters. area "none" lists entities that have no area yet. Not needed before a control call when you already have a clear name: the control tools resolve names themselves and ask when two things match. Examples: {query:"porch"}; {domain:"light", state:"on"}; {area:"none", domain:"light"}.',
    input: z.object({
      query: z.string().max(200).default('').describe('Words to look for; typos are fine. Empty = list by the filters only.'),
      domain: z.string().max(40).optional().describe('One domain: light, switch, sensor, binary_sensor, media_player, climate, cover, lock, camera, scene, script, automation, todo, timer, input_select…'),
      area: z.string().max(80).optional().describe('One area by name, or "none" for entities without an area.'),
      state: z.string().max(40).optional().describe('Only entities in this state, e.g. "on", "off", "playing", "unavailable".'),
      limit: z.number().int().min(1).max(100).default(20),
    }),
    annotations: RO,
  }, ({ query, domain, area, state, limit }) => {
    let area_id: string | undefined; let noAreaOnly = false; let areaName = '';
    if (area) { if (/^(none|no area|unassigned)$/i.test(area.trim())) noAreaOnly = true; else { const a = home.findArea(area); if (!a) return noArea(area); area_id = a.area_id; areaName = a.name; } }
    if (domain && !home.all({ domain }).length) { const doms = [...new Set(home.all().map((v) => v.domain))].sort(); return failWith('invalid_option', `No entities of domain "${domain}" in this home. Domains here: ${doms.join(', ')}.`, { valid_options: doms }); }
    let hits = home.search(query, { domain, area_id, noArea: noAreaOnly, limit: state ? 1000 : limit + 1 });
    if (state) hits = hits.filter((h) => h.state === state);
    const more = hits.length > limit; hits = hits.slice(0, limit);
    const views = hits.map((h) => home.view(h.entity_id)!).filter(Boolean);
    const scope = `${query ? ` for "${query}"` : ''}${domain ? ` in ${domain}` : ''}${noAreaOnly ? ' with no area' : areaName ? ` in ${areaName}` : ''}${state ? ` that are ${state}` : ''}`;
    if (!views.length) return out(`No entities match${scope}. Try fewer or different words, drop a filter, or call ha_overview to see what each area holds.`, { entities: [], count: 0 }, { kind: 'list', title: 'No matches', subtitle: query || scope.trim(), empty: 'Nothing matches. Try fewer words or drop a filter.' });
    return out(`${views.length} match${views.length === 1 ? '' : 'es'}${more ? ' (more exist; raise limit or narrow it)' : ''}${scope}:\n` + views.map(entityLine).join('\n'), { count: views.length, more, entities: views.map((v) => entityData(v)) },
      { kind: 'entities', title: query ? `“${query}”` : noAreaOnly ? 'No area' : areaName || 'Entities', subtitle: `${views.length}${more ? '+' : ''} found`, rows: query ? views.slice(0, 40).map(entityRow) : groupedRows(views, 60) });
  });

  tool('ha_get_state', {
    title: 'Get state',
    description: 'The current state of one or several entities, by id or by name, straight from the live cache (instant, always fresh). Use it for "is X on", "is the garage open", "is the front door locked", "what is the thermostat set to", "what\'s playing on the kitchen speaker" (attributes=true), and to check a change took effect. attributes=true adds every attribute (brightness, media title, source list, options, min/max…). For a whole room use ha_overview with area; for the past use ha_history. Examples: {entity:"kitchen lights"}; {entity:["climate.hallway","soundbar"], attributes:true}.',
    input: z.object({ entity: entityRef, attributes: z.boolean().default(false).describe('true = include all attributes, e.g. to see a select\'s options or a light\'s effect list.') }),
    annotations: RO,
  }, ({ entity, attributes }) => {
    const r = resolve({ entity }); if (!r.ok) return failTarget(r);
    const lines = r.entities.map((v) => entityLine(v) + ` | changed ${v.last_changed}` + (attributes ? `\n  ${JSON.stringify(trimAttrs(v.attributes))}` : ''));
    const off = r.entities.filter((v) => v.state === 'unavailable');
    return out(lines.join('\n') + (off.length ? `\nNote: ${off.length === r.entities.length ? (off.length === 1 ? 'it is' : 'all are') : `${off.length} are`} unavailable (device offline or unreachable); commands will not reach ${off.length === 1 ? 'it' : 'them'}.` : ''), { entities: r.entities.map((v) => entityData(v, attributes)) },
      { kind: 'entities', title: r.entities.length === 1 ? r.entities[0]!.name : `${r.entities.length} entities`, subtitle: r.entities.length === 1 ? [r.entities[0]!.area, r.entities[0]!.entity_id].filter(Boolean).join(' · ') : undefined, rows: r.entities.length > 6 ? groupedRows(r.entities, 60) : r.entities.map(entityRow) });
  });

  tool('ha_list_areas', {
    title: 'Areas and floors',
    description: 'Every floor and area with how many entities of each kind it holds, plus how many entities have no area yet. Use it to learn the room names before targeting by area. For what is on in a room use ha_overview with area. Example: {}.',
    input: z.object({}), annotations: RO,
  }, () => {
    const areas = [...ha.areas.values()].map((a) => {
      const ents = home.all({ area_id: a.area_id }).filter((v) => !v.category);
      const counts: Record<string, number> = {}; for (const v of ents) counts[v.domain] = (counts[v.domain] ?? 0) + 1;
      return { area_id: a.area_id, name: a.name, floor: a.floor_id ? ha.floors.get(a.floor_id)?.name ?? null : null, aliases: a.aliases ?? [], entities: ents.length, counts };
    }).sort((x, y) => String(x.floor).localeCompare(String(y.floor)) || x.name.localeCompare(y.name));
    const unassigned = home.all().filter((v) => !v.area_id && !v.category).length;
    const text = areas.map((a) => `${a.name}${a.floor ? ` (${a.floor})` : ''} [${a.area_id}]: ${Object.entries(a.counts).sort((x, y) => y[1] - x[1]).slice(0, 6).map(([d, n]) => `${n} ${d}`).join(', ') || 'empty'}`).join('\n');
    return out(`${areas.length} areas, ${ha.floors.size} floors; ${unassigned} entities have no area.\n${text}`, { areas, floors: [...ha.floors.values()].map((f) => ({ floor_id: f.floor_id, name: f.name, level: f.level ?? null })), unassigned_entities: unassigned },
      { kind: 'list', title: 'Areas', subtitle: `${areas.length} areas`, rows: areas.map((a) => ({ label: a.name, value: `${a.entities}`, sub: a.floor ?? undefined })) });
  });

  tool('ha_list_devices', {
    title: 'Devices',
    description: 'Physical devices (a bulb, a speaker, a camera) with maker, model, area and the entities each one provides. Use it for "what is this device" or "which entities belong together"; to find something to control use ha_search. Examples: {query:"speaker"}; {area:"Office"}.',
    input: z.object({ query: z.string().max(120).optional().describe('Words in the device name, maker or model, e.g. "bulb", "camera".'), area: z.string().max(80).optional().describe('Only devices in this area.'), limit: z.number().int().min(1).max(100).default(25) }),
    annotations: RO,
  }, ({ query, area, limit }) => {
    let area_id: string | undefined;
    if (area) { const a = home.findArea(area); if (!a) return noArea(area); area_id = a.area_id; }
    const q = (query ?? '').toLowerCase();
    const entsByDev = new Map<string, string[]>(); for (const r of ha.entityReg.values()) if (r.device_id && ha.states.has(r.entity_id)) { const l = entsByDev.get(r.device_id); if (l) l.push(r.entity_id); else entsByDev.set(r.device_id, [r.entity_id]); }
    const devs = [...ha.devices.values()].filter((d) => !d.disabled_by && (!area_id || d.area_id === area_id)).map((d) => ({ id: d.id, name: String(d.name_by_user || d.name || '(unnamed)'), manufacturer: d.manufacturer ?? null, model: d.model ?? null, area: d.area_id ? ha.areas.get(d.area_id)?.name ?? null : null, entities: entsByDev.get(d.id) ?? [] }))
      .filter((d) => !q || `${d.name} ${d.manufacturer} ${d.model} ${d.area}`.toLowerCase().includes(q)).filter((d) => d.entities.length).sort((a, b) => a.name.localeCompare(b.name));
    const shown = devs.slice(0, limit);
    return out(`${devs.length} device${devs.length === 1 ? '' : 's'}${devs.length > limit ? ` (showing ${limit})` : ''}:\n` + shown.map((d) => `${d.name} | ${[d.manufacturer, d.model].filter(Boolean).join(' ')} | ${d.area ?? 'no area'} | ${d.entities.slice(0, 6).join(', ')}${d.entities.length > 6 ? ` +${d.entities.length - 6}` : ''}`).join('\n'), { count: devs.length, devices: shown },
      { kind: 'list', title: 'Devices', subtitle: `${devs.length} found`, rows: shown.map((d) => ({ label: d.name, value: d.area ?? '', sub: [d.manufacturer, d.model].filter(Boolean).join(' ') })) });
  });

  tool('ha_list_services', {
    title: 'Services',
    description: 'What Home Assistant can do, for use with ha_call_service. No arguments: every domain with its service names. With domain (and optionally service): the fields each service takes. Only needed when no focused tool fits. Examples: {}; {domain:"remote"}; {domain:"light", service:"turn_on"}.',
    input: z.object({ domain: z.string().max(60).optional().describe('e.g. "light", "remote".'), service: z.string().max(80).optional().describe('e.g. "turn_on"; needs domain.') }),
    annotations: RO,
  }, ({ domain, service }) => {
    if (!domain) {
      const doms = Object.keys(ha.services).sort();
      return out(doms.map((d) => `${d}: ${Object.keys(ha.services[d]!).sort().join(', ')}`).join('\n'), { domains: Object.fromEntries(doms.map((d) => [d, Object.keys(ha.services[d]!).sort()])) }, { kind: 'list', title: 'Services', subtitle: `${doms.length} domains`, rows: doms.slice(0, 40).map((d) => ({ label: d, value: String(Object.keys(ha.services[d]!).length) })) });
    }
    const svc = ha.services[domain]; if (!svc) return failWith('not_found', `Home Assistant has no service domain "${domain}". Call ha_list_services without arguments for the list of domains.`, { valid_options: Object.keys(ha.services).sort() });
    const pick = service ? (svc[service] ? { [service]: svc[service]! } : null) : svc;
    if (!pick) return failWith('not_found', `There is no service ${domain}.${service}. ${domain} offers: ${Object.keys(svc).sort().join(', ')}.`, { valid_options: Object.keys(svc).sort() });
    const list = Object.entries(pick).map(([n, d]) => ({ service: `${domain}.${n}`, description: d.description ?? d.name ?? '', targets_entities: !!d.target, returns_response: !!d.response, fields: Object.fromEntries(Object.entries(d.fields ?? {}).filter(([, f]: any) => !f?.fields || true).slice(0, 30).map(([k, f]: [string, any]) => [k, { description: String(f?.description ?? f?.name ?? '').slice(0, 160), required: !!f?.required, example: f?.example, selector: f?.selector ? Object.keys(f.selector)[0] : undefined }])) }));
    const text = list.map((s) => `${s.service}${s.targets_entities ? ' (entity target)' : ''}: ${String(s.description).slice(0, 140)}\n` + Object.entries(s.fields).map(([k, f]: any) => `  ${k}${f.required ? '*' : ''}${f.selector ? ` <${f.selector}>` : ''}: ${f.description}${f.example !== undefined ? ` e.g. ${JSON.stringify(f.example)}` : ''}`).join('\n')).join('\n');
    return out(text, { services: list }, { kind: 'list', title: domain, subtitle: `${list.length} service${list.length === 1 ? '' : 's'}`, rows: list.slice(0, 40).map((s) => ({ label: s.service, sub: String(s.description).slice(0, 90) })) });
  });

  tool('ha_history', {
    title: 'History and statistics',
    description: 'What one entity\'s state or value was over time, and when it last changed. Use it for "when was the front door last opened", "how warm was the bedroom overnight", "how long was the heater on". Without "period": the recorded changes (default the last 24 hours, at most 31 days): numbers as min/max/mean plus a short series, on/off style states as the list of changes with times and minutes spent in each state. With "period" (hour, day, week, month): long-term statistics in buckets for averages and totals ("average power per day this week"); only sensors that measure or count have them. Not for who or what caused a change, or a house-wide timeline (ha_logbook). Examples: {entity:"front door", start:"7d"}; {entity:"sensor.living_room_temperature", period:"day", start:"30d"}.',
    input: z.object({
      entity: entityRef, start: z.string().max(40).optional().describe('ISO time, or how long ago: "90m", "6h", "2d", "1w". Default 24h (with period: 7d for hour, 30d for day, 12w for week, 52w for month).'), end: z.string().max(40).optional().describe('ISO time or how long ago; default now.'),
      period: z.enum(['hour', 'day', 'week', 'month']).optional().describe('Bucket size for long-term statistics. Leave out for the plain recorded history.'),
    }),
    annotations: RO,
  }, async ({ entity, start, end, period }) => {
    const r = resolve({ entity }); if (!r.ok) return failTarget(r);
    if (r.entities.length > 8) return failWith('invalid_argument', `That is ${r.entities.length} entities; history takes at most 8 per call. Name fewer.`);
    const DAY = 86400_000;
    const s = parseWhen(start, period ? { hour: 7, day: 30, week: 84, month: 364 }[period] * DAY : DAY), e = parseWhen(end, 0);
    if (e <= s) return failWith('invalid_argument', 'end must be after start. "start" is how long ago the window begins, e.g. "2d".');
    const name = (id: string) => home.view(id)?.name ?? id;
    const win = `${s.toISOString().slice(0, 16)}Z → ${e.toISOString().slice(0, 16)}Z`;
    if (period) {
      const maxDays = { hour: 14, day: 366, week: 1100, month: 1100 }[period];
      if (e.getTime() - s.getTime() > maxDays * DAY) return failWith('window_too_large', `With period "${period}" the window is limited to ${maxDays} days. Use a larger period or a later start.`, { max_days: maxDays });
      const stats = await getStatistics(ha, r.entities.map((v) => v.entity_id), s, e, period);
      const missing = r.entities.filter((v) => !stats.some((x) => x.entity_id === v.entity_id));
      if (!stats.length) return failWith('unsupported', `${missing.map((v) => v.name).join(', ')}: no long-term statistics. Only sensors that measure or count (temperature, power, energy…) keep them. Call ha_history again without "period" for the recorded changes.`);
      const stamp = (iso: string) => (period === 'hour' ? iso.slice(5, 16).replace('T', ' ') : iso.slice(0, 10));
      const lines = stats.map((x) => `${name(x.entity_id)} (${x.entity_id}), per ${period}: ${x.kind === 'measurement' ? `mean ${x.mean} min ${x.min} max ${x.max}` : `total ${x.total}`}${x.unit ? ' ' + x.unit : ''} over ${x.buckets.length} ${period}s\n` + x.buckets.slice(-31).map((b) => `  ${stamp(b.start)}: ${x.kind === 'measurement' ? `${b.mean}${b.min !== undefined ? ` (${b.min} to ${b.max})` : ''}` : b.change}`).join('\n'));
      return out(`Statistics per ${period}, ${win}\n${lines.join('\n')}${missing.length ? `\nNo statistics for: ${missing.map((v) => v.entity_id).join(', ')} (call without "period" for those).` : ''}`, { start: s.toISOString(), end: e.toISOString(), period, statistics: stats, no_statistics: missing.map((v) => v.entity_id) },
        { kind: 'history', title: stats.length === 1 ? name(stats[0]!.entity_id) : 'Statistics', subtitle: `per ${period} · ${win}`,
          stats: stats.length === 1 ? (stats[0]!.kind === 'measurement' ? [{ label: 'Mean', value: `${stats[0]!.mean}`, sub: stats[0]!.unit }, { label: 'Min', value: `${stats[0]!.min}` }, { label: 'Max', value: `${stats[0]!.max}` }] : [{ label: 'Total', value: `${stats[0]!.total}`, sub: stats[0]!.unit }]) : undefined,
          spark: stats.map((x) => ({ label: name(x.entity_id), unit: x.unit, points: x.buckets.slice(-60).map((b) => [b.start, (x.kind === 'measurement' ? b.mean : b.change) ?? 0] as [string, number]), min: x.min, max: x.max })) });
    }
    if (e.getTime() - s.getTime() > 31 * DAY) return failWith('window_too_large', 'Plain history is limited to 31 days per call. For longer spans pass period "day" (or week, month) to get long-term statistics.', { max_days: 31 });
    const series = await getHistory(ha, r.entities.map((v) => v.entity_id), s, e);
    const lines = series.map((x) => x.kind === 'numeric'
      ? `${name(x.entity_id)} (${x.entity_id}): ${x.samples} samples, min ${x.min} max ${x.max} mean ${x.mean}${x.unit ? ' ' + x.unit : ''}, now ${x.last}`
      : `${name(x.entity_id)} (${x.entity_id}): ${x.samples ? `${x.transitions!.length} changes${x.truncated ? ' (latest 60 shown)' : ''}; minutes by state ${JSON.stringify(x.durations)}` : 'nothing recorded in this window'}\n` + x.transitions!.slice(-15).map((t) => `  ${t.at} → ${t.state}`).join('\n'));
    const discrete = series.filter((x) => x.kind === 'discrete');
    const card: Card = { kind: 'history', title: series.length === 1 ? name(series[0]!.entity_id) : 'History', subtitle: win,
      spark: series.filter((x) => x.kind === 'numeric').map((x) => ({ label: name(x.entity_id), unit: x.unit, points: x.points!, min: x.min, max: x.max })),
      stats: series.length === 1 && series[0]!.kind === 'numeric' ? [{ label: 'Now', value: `${series[0]!.last}`, sub: series[0]!.unit }, { label: 'Mean', value: `${series[0]!.mean}` }, { label: 'Min', value: `${series[0]!.min}` }, { label: 'Max', value: `${series[0]!.max}` }] : undefined,
      rows: discrete.flatMap((x) => x.transitions!.slice(-8).reverse().map((t) => ({ label: name(x.entity_id), value: t.state, sub: t.at }))),
      timeline: discrete.flatMap((x) => x.transitions!.slice(-20).map((t) => ({ at: t.at, label: name(x.entity_id), value: t.state }))).sort((x, y) => y.at.localeCompare(x.at)).slice(0, 40),
      empty: 'Nothing recorded in this window.' };
    return out(`History ${s.toISOString()} → ${e.toISOString()}\n` + lines.join('\n'), { start: s.toISOString(), end: e.toISOString(), series }, card);
  });

  tool('ha_logbook', {
    title: 'Logbook',
    description: 'Timeline of what happened in the house and who or what caused each change: a person, an automation or a script. Newest first; default the last 6 hours, at most 14 days. Use it for "who turned on the porch light", "what happened overnight", "did the goodnight script run". Not for one entity\'s values or "when did X last open" (ha_history), this server\'s own changes (ha_recent_writes) or Home Assistant\'s errors (ha_error_log). Examples: {}; {start:"12h"}; {entity:"porch light", start:"1d"}.',
    input: z.object({ entity: entityRef.optional().describe('Only these entities (id or name). Leave out for the whole house.'), start: z.string().max(40).optional().describe('ISO time or how long ago, e.g. "6h", "2d". Default 6h.'), end: z.string().max(40).optional().describe('ISO time or how long ago; default now.'), limit: z.number().int().min(1).max(200).default(50) }),
    annotations: RO,
  }, async ({ entity, start, end, limit }) => {
    let ids: string[] | undefined;
    if (entity) { const r = resolve({ entity }); if (!r.ok) return failTarget(r); ids = r.entities.map((v) => v.entity_id); }
    const s = parseWhen(start, 6 * 3600_000), e = parseWhen(end, 0);
    if (e <= s) return failWith('invalid_argument', 'end must be after start. "start" is how long ago the window begins, e.g. "6h".');
    if (e.getTime() - s.getTime() > 14 * 86400_000) return failWith('window_too_large', 'The logbook is limited to 14 days per call. Use a later start, or ha_history with period "day" for long spans.', { max_days: 14 });
    const lb = await getLogbook(ha, s, e, ids, limit);
    return out(`${lb.total} entries${lb.total > limit ? ` (newest ${limit} shown)` : ''}, ${s.toISOString()} → ${e.toISOString()}\n` + lb.entries.map((x) => `${x.when} | ${oneLine(x.name)} | ${oneLine(x.message, 300)}${x.by ? ` | by ${oneLine(x.by)}` : ''}`).join('\n'), { total: lb.total, entries: lb.entries },
      { kind: 'log', title: 'Logbook', subtitle: `${lb.total} entries`, rows: lb.entries.slice(0, 30).map((x) => ({ label: x.name, value: x.message.slice(0, 60), sub: `${x.when}${x.by ? ' · ' + x.by : ''}` })),
        timeline: lb.entries.slice(0, 60).map((x) => ({ at: x.when, label: x.name, value: x.message.slice(0, 90), by: x.by })), empty: 'Nothing happened in this window.' });
  });

  tool('ha_camera_snapshot', {
    title: 'Camera snapshot',
    description: 'A still image from one camera, returned as a picture you can look at. Use it when the person asks to see a camera or asks something only a picture answers ("show me the front door", "is anyone at the door", "is there a package"). For open, closed or locked state use ha_get_state: it is exact and instant. Nothing is stored. One camera per call. Example: {camera:"front door"}.',
    input: z.object({ camera: z.string().min(1).max(200).describe('Camera entity id or name, e.g. "front door".') }),
    annotations: RO,
  }, async ({ camera }) => {
    const r = home.resolveTarget({ entity: camera }, { domains: ['camera'] }); if (!r.ok) return failTarget(r);
    { const w = wrongKind(r.entities, ['camera'], 'a camera'); if (w) return w; }
    if (r.entities.length > 1) return failWith('ambiguous_entity', `"${camera}" matches ${r.entities.length} cameras: ${r.entities.map((v) => `${v.entity_id} (${v.name})`).join(', ')}. Repeat with one.`, { candidates: toCandidates(r.entities) });
    const cam = r.entities[0]!;
    if (cam.state === 'unavailable') return failWith('entity_unavailable', `${cam.name} (${cam.entity_id}) is unavailable right now (the camera is offline), so there is no picture. ha_search with domain "camera" shows which cameras are up.`);
    if (cameraLimiter.limited(currentCtx().client)) return failWith('rate_limited', 'Too many camera snapshots in a short time. Wait a minute, then ask once.', { hint: 'Wait about a minute, then repeat the call once.' });
    const res = await ha.rest('GET', `/api/camera_proxy/${cam.entity_id}`, undefined, { binary: true, timeoutMs: 20000 });
    if (!res.ok || !res.buffer) return failWith('ha_error', `Home Assistant could not get a still from ${cam.name} (HTTP ${res.status}); the camera may be busy or asleep. Try once more in a few seconds.`);
    let buf = res.buffer; let mime = (res.contentType || 'image/jpeg').split(';')[0]!;
    if (buf.length > 700 * 1024) { const small = await downscale(buf).catch(() => null); if (small) { buf = small; mime = 'image/jpeg'; } }
    if (buf.length > 4 * 1024 * 1024) return failWith('unsupported', 'The camera image is too large to return even after shrinking. Nothing to retry.');
    audit({ tool: 'ha_camera_snapshot', result: 'ok', action: 'camera.snapshot (read)', entities: [cam.entity_id], note: `${buf.length} bytes` });
    const when = new Date().toISOString();
    return out(`Snapshot from ${cam.name} (${cam.entity_id}) at ${when}, ${Math.round(buf.length / 1024)} KB.`, { entity_id: cam.entity_id, name: cam.name, taken_at: when, bytes: buf.length, mime_type: mime },
      { kind: 'image', title: cam.name, subtitle: when }, { extra: [{ type: 'image', data: buf.toString('base64'), mimeType: mime }] });
  });

  tool('ha_list_automations', {
    title: 'Automations',
    description: 'Every automation with whether it is enabled and when it last ran. Use ha_get_automation for what one does, ha_automation_control to enable, disable or run one. Examples: {}; {query:"light"}.',
    input: z.object({ query: z.string().max(120).optional().describe('Filter by words in the name.') }),
    annotations: RO,
  }, ({ query }) => {
    const q = (query ?? '').toLowerCase();
    const list = automationIndex(ha).filter((a) => !q || a.alias.toLowerCase().includes(q) || a.entity_id.includes(q));
    return out(`${list.length} automation${list.length === 1 ? '' : 's'}:\n` + list.map((a) => `${a.entity_id} | ${a.alias} | ${a.state === 'on' ? 'enabled' : a.state === 'off' ? 'disabled' : a.state} | last ran ${a.last_triggered ?? 'never'} | id ${a.id ?? '(yaml, not editable here)'}`).join('\n'), { count: list.length, automations: list },
      { kind: 'list', title: 'Automations', subtitle: `${list.filter((a) => a.state === 'on').length} enabled of ${list.length}`, rows: list.slice(0, 40).map((a) => ({ label: a.alias, value: a.state === 'on' ? 'enabled' : 'disabled', sub: a.last_triggered ? `last ran ${a.last_triggered.slice(0, 16)}` : 'never ran', on: a.state === 'on', entity_id: a.entity_id })) });
  });

  tool('ha_get_automation', {
    title: 'Read automation',
    description: 'The full configuration of one automation as YAML (triggers, conditions, actions). Always read this before proposing an edit with ha_automation_save. Example: {automation:"porch light at dusk"}.',
    input: z.object({ automation: z.string().min(1).max(200).describe('Automation entity id, config id, or name.') }),
    annotations: RO,
  }, async ({ automation }) => {
    const a = findAutomation(home, automation); if ('error' in a) return fail(a.error, a.data);
    if (!a.id) return failWith('unsupported', `${a.alias} is defined in YAML on the Home Assistant host and has no config id, so it cannot be read or edited from here. ha_automation_control can still enable, disable or trigger it.`);
    const cfg = await getAutomationConfig(ha, a.id); if (!cfg) return failWith('not_found', `Home Assistant has no stored config for automation id ${a.id} (it may have just been deleted). ha_list_automations shows the current ones.`);
    const yaml = toYaml(normalize(cfg));
    return out(`${a.alias} (${a.entity_id}, id ${a.id}) is ${a.state === 'on' ? 'enabled' : 'disabled'}; last ran ${a.last_triggered ?? 'never'}.\n${yaml}`, { ...a, config: cfg, yaml }, { kind: 'diff', title: a.alias, subtitle: `${a.state === 'on' ? 'enabled' : 'disabled'} · id ${a.id}`, diff: yaml });
  });

  tool('ha_render_template', {
    title: 'Render template',
    description: 'Evaluate a Home Assistant Jinja2 template and return the text. For computed questions no other tool answers, e.g. {{ states.light | selectattr("state","eq","on") | list | count }}. Read-only. For plain states use ha_get_state or ha_search; they are faster and need no template. Example: {template:"{{ states.sensor | selectattr(\\"state\\",\\"eq\\",\\"unavailable\\") | list | count }}"}.',
    input: z.object({ template: z.string().min(1).max(4000).describe('Jinja2 template text, e.g. "{{ states(\'sensor.x\') }}".') }),
    annotations: RO,
  }, async ({ template }) => {
    const r = await ha.rest('POST', '/api/template', { template }, { timeoutMs: 15000 });
    if (!r.ok) return failWith('invalid_argument', `Home Assistant could not render the template: ${String(r.json?.message ?? r.text ?? `HTTP ${r.status}`).split('\n')[0]!.slice(0, 300)}. Fix the template and call again; for plain state reads ha_get_state is simpler.`);
    // a template can read any attribute, including camera access tokens: the same scrubber as the log reader runs over the result
    const text = scrub(String(r.text ?? ''));
    return out(clip(text, 8000) || '(empty result)', { result: text.slice(0, 8000) }, { kind: 'list', title: 'Template result', subtitle: text.slice(0, 200) });
  });

  tool('ha_health', {
    title: 'Health check',
    description: 'Connection check: is this server connected to Home Assistant. Also returns the raw unavailable entities, low batteries and pending updates. Use it for "is the server connected?" and when another tool says Home Assistant is unreachable. For "what is offline", "which batteries", "is anything wrong" use ha_anomalies, which ranks and explains the same things and more. For integration error messages use ha_error_log. Example: {}.',
    input: z.object({}), annotations: RO,
  }, () => {
    const all = home.all();
    const unavailable = all.filter((v) => v.state === 'unavailable' && !v.category);
    const low = all.filter((v) => v.domain === 'sensor' && v.attributes?.device_class === 'battery' && Number(v.state) <= 20 && v.state !== '');
    const updates = all.filter((v) => v.domain === 'update' && v.state === 'on');
    const text = [`Server ${VERSION}: Home Assistant ${ha.connected ? 'connected' : 'NOT connected'}${ha.haVersion ? ` (${ha.haVersion})` : ''}; ${ha.states.size} entities, ${ha.areas.size} areas, ${ha.devices.size} devices.`,
      `Unavailable (${unavailable.length}): ${unavailable.slice(0, 25).map((v) => v.entity_id).join(', ')}${unavailable.length > 25 ? ' …' : ''}`,
      `Low battery (${low.length}): ${low.map((v) => `${v.name} ${v.state}%`).join(', ') || 'none'}`,
      `Updates available (${updates.length}): ${updates.slice(0, 15).map((v) => v.name).join(', ') || 'none'}`].join('\n');
    return out(text, { connected: ha.connected, ha_version: ha.haVersion, server_version: VERSION, entities: ha.states.size, unavailable: unavailable.map((v) => v.entity_id), low_battery: low.map((v) => ({ entity_id: v.entity_id, name: v.name, percent: Number(v.state) })), updates: updates.map((v) => v.entity_id) },
      { kind: 'overview', title: ha.connected ? 'Connected' : 'Not connected', tone: ha.connected ? 'ok' : 'danger', subtitle: `Home Assistant ${ha.haVersion ?? ''}`, rows: [{ label: 'Unavailable', value: String(unavailable.length), tone: unavailable.length ? 'warn' : 'ok' }, { label: 'Low battery', value: String(low.length), tone: low.length ? 'warn' : 'ok' }, { label: 'Updates', value: String(updates.length) }] });
  });

  tool('ha_recent_writes', {
    title: 'Recent writes',
    description: 'The audit trail of this server: the latest changes made through it by any agent (and blocked or previewed attempts), newest first, each with its time and a write id usable with ha_undo. Use it for "what did you just change", "what did agents change today" (raise limit and read the times), or to find the id to undo. It does not see changes made in the Home Assistant app, by automations or at a wall switch: for those use ha_logbook. Example: {limit:10}.',
    input: z.object({ limit: z.number().int().min(1).max(100).default(15) }), annotations: RO,
  }, ({ limit }) => {
    const w = recentWrites(limit);
    return out(w.length ? w.map((x) => `${x.ts} | ${x.id} | ${x.result} | ${x.tool} ${x.action} | ${(x.entities ?? []).slice(0, 4).join(', ')}${(x.entities ?? []).length > 4 ? ' …' : ''} | ${x.source}`).join('\n') : 'No writes logged yet.', { writes: w },
      { kind: 'log', title: 'Recent writes', subtitle: `${w.length} shown`, rows: w.slice(0, 30).map((x) => ({ label: x.action, value: x.result, sub: `${x.ts.slice(0, 19)} · ${(x.entities ?? []).slice(0, 2).join(', ')}`, tone: x.result === 'ok' ? 'ok' : x.result === 'preview' ? 'info' : 'warn' })) });
  });

  // ============================== writes ==============================
  tool('ha_control', {
    title: 'Turn things on or off, set lights',
    description: 'Turn things on or off: lights, switches, plugs, fans, and other plain on/off things (a humidifier, a vacuum: turn_on starts cleaning, turn_off sends it home). Target by name ("kitchen lights", "desk lamp 1"), or by area or floor plus domain, with "except" to leave things out. Light settings ride on turn_on, also for lights already on: brightness, colour, warmth, effect and transition (see the parameters). Fans take percentage. Returns before → after per entity and a write id for ha_undo. A name that fits several things changes nothing and lists them: repeat with an entity id. Not for: a routine phrase or a whole-house or mixed request (ha_plan), scenes and scripts (ha_run), thermostat (ha_climate), speakers and TVs (ha_media), blinds and garage (ha_cover), locks, alarm and siren (ha_security), numbers, selects, timers and buttons (ha_set_value), automations (ha_automation_control). Examples: {entity:"kitchen lights", action:"turn_off"}; {floor:"upstairs", domain:"light", except:"bedroom", action:"turn_off"}; {entity:"desk lamp 1", action:"turn_on", brightness_pct:40, color_name:"warm white"}.',
    input: z.object({
      entity: entityRef.optional(), area: z.string().max(80).optional().describe('Whole area instead of named entities, e.g. "Office"; needs "domain".'), floor: z.string().max(80).optional().describe('Whole floor, e.g. "upstairs", "downstairs"; needs "domain".'),
      domain: z.string().max(40).optional().describe('Kind of entity when targeting an area or floor: "light", "switch", "fan"…'),
      except: entityRef.optional().describe('Names, ids or areas to leave out of the target, e.g. "bedroom" or ["tv lights","light.example_lamp"].'),
      action: z.enum(['turn_on', 'turn_off', 'toggle']),
      brightness_pct: z.number().min(1).max(100).optional().describe('Absolute brightness, 1 to 100.'),
      brightness_step_pct: z.number().min(-100).max(100).optional().describe('Relative brightness in points: 20 = brighter, -20 = dimmer. For "a bit" use 15.'),
      color_temp_kelvin: z.number().int().min(1500).max(9000).optional().describe('White tone: 2200 candle, 2700 warm, 4000 neutral, 6500 daylight.'),
      warmth: z.enum(['warmer', 'cooler']).optional().describe('Shift each light\'s white tone one step (500 K) from where it is now.'),
      rgb_color: z.tuple([z.number().int().min(0).max(255), z.number().int().min(0).max(255), z.number().int().min(0).max(255)]).optional().describe('Exact colour as [r,g,b].'),
      color_name: z.string().max(40).optional().describe('Colour by name: "red", "teal", "purple"… or a white: "warm white", "soft white", "cool white", "daylight".'),
      effect: z.string().max(60).optional().describe('A light effect by name, from the light\'s own list (ha_get_state with attributes=true shows it), e.g. "candle".'),
      transition: z.number().min(0).max(300).optional().describe('Seconds to fade (lights).'),
      percentage: z.number().min(0).max(100).optional().describe('Fan speed, 0 to 100.'),
      ...confirmShape,
    }),
    annotations: WR,
  }, async (a) => {
    const r = resolve({ entity: a.entity, area: a.area, floor: a.floor, domain: a.domain, except: a.except }, a.domain ? undefined : CONTROL_DOMAINS); if (!r.ok) return failTarget(r);
    const bad = r.entities.filter((v) => ['lock', 'alarm_control_panel'].includes(v.domain));
    if (bad.length) return failWith('wrong_domain', `${bad.map((v) => v.entity_id).join(', ')}: locks and alarms go through ha_security, which always previews first. Nothing changed.`, { hint: 'Call ha_security with this entity.' });
    const lightOpt = a.brightness_pct !== undefined || a.brightness_step_pct !== undefined || a.color_temp_kelvin !== undefined || !!a.rgb_color || !!a.color_name || !!a.warmth || !!a.effect;
    if (lightOpt && a.action !== 'turn_on') return failWith('invalid_argument', `Brightness, colour, warmth and effect only go with action "turn_on" (it also adjusts lights that are already on). For ${a.action} leave them out.`);
    if (lightOpt && !r.entities.some((v) => v.domain === 'light')) return failWith('wrong_domain', `Brightness, colour and effect are light settings, but ${r.entities.slice(0, 4).map((v) => v.entity_id).join(', ')} ${r.entities.length === 1 ? 'is' : 'are'} not ${r.entities.length === 1 ? 'a light' : 'lights'}. Leave them out, or target the light.`);
    if ([a.color_temp_kelvin !== undefined, !!a.rgb_color, !!a.color_name, !!a.warmth].filter(Boolean).length > 1) return failWith('invalid_argument', 'Pass only one of color_temp_kelvin, rgb_color, color_name, warmth: they all set the colour.');
    if (a.brightness_pct !== undefined && a.brightness_step_pct !== undefined) return failWith('invalid_argument', 'Pass brightness_pct (absolute) or brightness_step_pct (relative), not both.');
    if (a.percentage !== undefined && !r.entities.some((v) => v.domain === 'fan')) return failWith('wrong_domain', '"percentage" is a fan speed, and none of the targets is a fan. For light brightness use brightness_pct.');
    const named = a.color_name ? colourByName(a.color_name) : undefined;
    if (a.color_name && !named) return failWith('invalid_option', `"${a.color_name}" is not a colour name that can be sent. Use a plain name (${COMMON_COLOURS.slice(0, 12).join(', ')}…), a white (${Object.keys(WHITES).slice(0, 5).join(', ')}), or rgb_color.`, { valid_options: [...COMMON_COLOURS, ...Object.keys(WHITES)] });
    const kelvin = a.color_temp_kelvin ?? named?.kelvin;
    const groups = new Map<string, EntityView[]>(); for (const v of r.entities) { const l = groups.get(v.domain); if (l) l.push(v); else groups.set(v.domain, [v]); }
    const results: ActionResult[] = []; const skipped: string[] = []; const reqs: ActionRequest[] = [];
    const add = (domain: string, service: string, entities: EntityView[], data: Record<string, any>) => { reqs.push({ tool: 'ha_control', domain, service, entities, data }); };
    // the bulk rule is about the whole call: several kinds of device must not add up past the limit unnoticed
    if (groups.size > 1 && r.entities.length > LIMITS.bulkConfirm) return failWith('invalid_target', `That is ${r.entities.length} entities of ${groups.size} kinds in one call (more than ${LIMITS.bulkConfirm}). Nothing changed. Repeat once per kind with "domain" (${[...groups.keys()].join(', ')}), so each part gets its own preview and confirmation, or ask for a plan with ha_plan.`, { hint: 'Split the call by domain, or use ha_plan.' });
    for (const [domain, ents] of groups) {
      if (domain === 'scene' && a.action !== 'turn_on') { results.push({ status: 'error', action: `scene.${a.action}`, summary: 'Scenes can only be turned on (use ha_run). To undo one, turn the lights off or run another scene.', changes: [], error: 'not supported: scenes can only be turned on' }); continue; }
      if (domain === 'vacuum') { if (a.action === 'toggle') { results.push({ status: 'error', action: 'vacuum.toggle', summary: 'A vacuum cannot be toggled: use turn_on (start cleaning) or turn_off (return to its dock).', changes: [], error: 'not supported: vacuum toggle' }); continue; } add('vacuum', a.action === 'turn_on' ? 'start' : 'return_to_base', ents, {}); continue; }
      if (domain === 'light' && a.action === 'turn_on' && lightOpt) {
        // lights differ in what they can do, and "warmer" starts from each light's own tone: plan per light, then send one call per distinct plan
        const plans = new Map<string, { data: Record<string, any>; ents: EntityView[] }>(); let effectMiss: string[] | null = null;
        for (const v of ents) {
          const at = v.attributes ?? {}; const modes: string[] | undefined = Array.isArray(at.supported_color_modes) ? at.supported_color_modes : undefined; // groups often do not say
          const can = (k: 'dim' | 'white' | 'colour') => !modes || modes.some((m) => (k === 'dim' ? m !== 'onoff' : k === 'colour' ? COLOUR_MODES.includes(m) : m === 'color_temp' || COLOUR_MODES.includes(m)));
          const data: Record<string, any> = {}; let skip = '';
          if (a.brightness_pct !== undefined || a.brightness_step_pct !== undefined) { if (!can('dim')) skip = 'cannot dim'; else if (a.brightness_pct !== undefined) data.brightness_pct = a.brightness_pct; else data.brightness_step_pct = a.brightness_step_pct; }
          const lo = Number(at.min_color_temp_kelvin) || 2000, hi = Number(at.max_color_temp_kelvin) || 6500;
          if (!skip && kelvin !== undefined) { if (!can('white')) skip = 'has no white tones'; else data.color_temp_kelvin = Math.max(lo, Math.min(hi, kelvin)); }
          if (!skip && (a.rgb_color || named?.css)) { if (!can('colour')) skip = 'is white only'; else if (a.rgb_color) data.rgb_color = a.rgb_color; else data.color_name = named!.css; }
          if (!skip && a.warmth) {
            if (v.state !== 'on') skip = 'is off'; else if (!can('white')) skip = 'has no white tones';
            else { const cur = Number(at.color_temp_kelvin) || 3000; const next = Math.max(lo, Math.min(hi, cur + (a.warmth === 'warmer' ? -500 : 500))); if (next === cur) skip = `is already at its ${a.warmth === 'warmer' ? 'warmest' : 'coolest'}`; else data.color_temp_kelvin = next; }
          }
          if (!skip && a.effect) {
            const list: string[] = Array.isArray(at.effect_list) ? at.effect_list.filter((x: unknown) => typeof x === 'string' && x) : [];
            if (!list.length) skip = 'has no effects'; else { const m = matchOption(a.effect, list); if (m.ok) data.effect = m.value; else { skip = `has no effect "${a.effect}"`; effectMiss = m.close; } }
          }
          if (skip) { skipped.push(`${v.name} ${skip}`); continue; }
          if (a.transition !== undefined) data.transition = a.transition;
          const key = JSON.stringify(data); const p = plans.get(key); if (p) p.ents.push(v); else plans.set(key, { data, ents: [v] });
        }
        if (!plans.size && effectMiss) return failWith('invalid_option', `"${a.effect}" is not an effect of ${ents.length === 1 ? ents[0]!.name : 'these lights'}. Effects: ${effectMiss.join(', ')}. Repeat with one of them.`, { valid_options: effectMiss });
        // splitting a big target into small calls must not slip under the bulk-change confirmation
        if (plans.size > 1 && ents.length > LIMITS.bulkConfirm) return failWith('invalid_argument', `That is ${ents.length} lights with different capabilities or tones, more than can be adjusted relative to each one in a single call. Do it one area at a time.`);
        for (const p of plans.values()) add('light', 'turn_on', p.ents, p.data);
        continue;
      }
      let service: string = a.action; const data: Record<string, any> = {};
      if (domain === 'cover') service = a.action === 'turn_on' ? 'open_cover' : a.action === 'turn_off' ? 'close_cover' : 'toggle';
      if (domain === 'light' && a.transition !== undefined) data.transition = a.transition;
      if (domain === 'fan' && a.action === 'turn_on' && a.percentage !== undefined) data.percentage = a.percentage;
      add(domain, service, ents, data);
    }
    // all parts together: one sensitive part means nothing runs before the yes, so a repeat with the token never runs a part twice
    if (reqs.length) results.push(...await executeBatch(home, reqs, a));
    if (!results.length) return failWith('unsupported', `Nothing was changed: ${skipped.join('; ')}. ha_get_state with attributes=true shows what each light supports.`, { skipped });
    const o = actionOut(results, a.action.replace('_', ' '));
    const offline = r.entities.filter((v) => v.state === 'unavailable');
    const notes = [skipped.length ? `Skipped: ${skipped.join('; ')}.` : '', offline.length && o.structuredContent.status === 'done' ? `Offline, so no response expected: ${offline.slice(0, 6).map((v) => v.name).join(', ')}${offline.length > 6 ? ` +${offline.length - 6}` : ''}.` : ''].filter(Boolean);
    if (notes.length) { o.content[0].text = clip(`${o.content[0].text}\n${notes.join('\n')}`); if (skipped.length) o.structuredContent.skipped = skipped; if (offline.length) o.structuredContent.offline = offline.map((v) => v.entity_id); }
    return o;
  });

  tool('ha_call_service', {
    title: 'Call any service',
    description: 'Last resort: call a Home Assistant service (domain.service) directly, for what no focused tool covers. First check the focused tools, they validate and explain better: ha_control (on/off, lights, fans), ha_run (scenes, scripts), ha_climate, ha_media, ha_cover, ha_security, ha_set_value (numbers, selects, timers, buttons), ha_todo, ha_notify, ha_calendar, ha_weather. ha_list_services shows the fields a service takes. Targets go in "entity" or "area", never inside data. Same safety rules as every write; some domains (shell_command, recorder…) are refused; of hassio only add-on restart/start/stop work (addon_* with data {addon:"<slug>"} or app_* with {app:"<slug>"}), each after a yes. Example: {domain:"remote", service:"send_command", entity:"remote.example_tv", data:{command:"menu"}}.',
    input: z.object({
      domain: z.string().min(1).max(60).regex(/^[a-z0-9_]+$/).describe('Service domain, e.g. "remote".'), service: z.string().min(1).max(80).regex(/^[a-z0-9_]+$/).describe('Service name, e.g. "send_command".'),
      entity: entityRef.optional(), area: z.string().max(80).optional().describe('Target every entity of "domain" in this area.'),
      data: z.record(z.string(), z.unknown()).optional().describe('Service data without targets, e.g. {"command":"menu"}.'),
      return_response: z.boolean().optional().describe('true for services that return data (weather.get_forecasts, calendar.get_events).'),
      ...confirmShape,
    }),
    annotations: DANGER,
  }, async (a) => {
    if (!ha.services[a.domain]?.[a.service] && verdictFor(home, { domain: a.domain, service: a.service, entities: [], data: {} }).level === 'deny') return actionOut([await act('ha_call_service', a.domain, a.service, [], {}, a)], `${a.domain}.${a.service}`);
    if (!ha.services[a.domain]?.[a.service]) { const have = ha.services[a.domain] ? Object.keys(ha.services[a.domain]!).sort() : null; return failWith('not_found', `Home Assistant has no service ${a.domain}.${a.service}. ${have ? `${a.domain} offers: ${have.slice(0, 30).join(', ')}.` : `There is no "${a.domain}" domain; ha_list_services lists them.`}`, { valid_options: have ?? Object.keys(ha.services).sort() }); }
    let entities: EntityView[] = [];
    if (a.entity !== undefined || a.area) {
      const sameDomain = !['homeassistant', 'group', 'scene', 'notify', 'tts'].includes(a.domain);
      const r = resolve({ entity: a.entity, area: a.area, domain: a.area && a.entity === undefined ? a.domain : undefined }, a.entity !== undefined && sameDomain ? [a.domain] : undefined);
      if (!r.ok) return failTarget(r);
      entities = r.entities;
    }
    const data = { ...(a.data ?? {}) } as Record<string, any>;
    for (const k of ['entity_id', 'area_id', 'device_id', 'floor_id', 'label_id']) if (k in data) return failWith('invalid_argument', `Put targets in "entity" or "area", not in data.${k}, so the safety checks see them. Repeat with data.${k} moved to "entity".`);
    const res = await act('ha_call_service', a.domain, a.service, entities, data, a, { returnResponse: a.return_response });
    const o = actionOut([res], `${a.domain}.${a.service}`);
    if (res.response !== undefined) { const s = JSON.stringify(res.response); o.content[0].text = clip(`${o.content[0].text}\nResponse: ${s}`); o.structuredContent.response = s.length > 60000 ? { truncated: true, text: s.slice(0, 60000) } : res.response; }
    return o;
  });

  tool('ha_run', {
    title: 'Run a scene or script',
    description: 'Activate a scene or start a script the person named ("run the movie scene", "Living Room Relax", "script.example_routine"). Scenes set a group of lights to a saved look; scripts run a saved sequence and can take variables. If several match, nothing runs and the candidates come back. Not for a routine phrase with no scene named ("movie time", "goodnight": use ha_plan, which picks the right scenes and scripts), and not for automations (ha_automation_control). To see what exists: ha_search with domain "scene" or "script". Examples: {name:"movie"}; {name:"script.example_routine"}; {name:"Kitchen Bright", transition:2}.',
    input: z.object({ name: z.string().min(1).max(200).describe('Scene or script: entity id or name.'), variables: z.record(z.string(), z.unknown()).optional().describe('Script variables, e.g. {"minutes":10}.'), transition: z.number().min(0).max(300).optional().describe('Scene fade in seconds.'), ...confirmShape }),
    annotations: WR,
  }, async (a) => {
    const r = home.resolveTarget({ entity: a.name }, { domains: ['scene', 'script'] }); if (!r.ok) return failTarget(r);
    { const w = wrongKind(r.entities, ['scene', 'script'], 'a scene or script'); if (w) return w; }
    if (r.entities.length > 1) return failWith('ambiguous_entity', `"${a.name}" matches ${r.entities.length} scenes or scripts: ${r.entities.slice(0, 6).map((v) => `${v.entity_id} (${v.name})`).join(', ')}. Repeat with one entity id.`, { candidates: toCandidates(r.entities) });
    const v = r.entities[0]!;
    if (v.state === 'unavailable') return failWith('entity_unavailable', `${v.name} (${v.entity_id}) is unavailable right now (its lights or bridge are offline), so it cannot run. Check ha_health.`);
    const res = v.domain === 'scene'
      ? await act('ha_run', 'scene', 'turn_on', [v], a.transition !== undefined ? { transition: a.transition } : {}, a, { settleMs: 2500 })
      : await act('ha_run', 'script', 'turn_on', [v], a.variables ? { variables: a.variables } : {}, a, { settleMs: 1200 });
    if (res.status === 'done') res.summary = `Done. ${v.domain === 'scene' ? 'Activated scene' : 'Started script'} ${v.name} (${v.entity_id}). (write ${res.write_id})`;
    return actionOut([res], v.name);
  });

  tool('ha_climate', {
    title: 'Thermostat, humidifier, water heater',
    description: 'Set a thermostat\'s target temperature, mode (off, heat, cool, heat_cool, auto), preset or fan mode; a humidifier\'s target humidity or mode; a water heater\'s temperature or mode. With one thermostat in the home "entity" can be left out. Values are checked against what the device accepts (its modes and range) before anything is sent. To only read it use ha_get_state; to switch a humidifier on or off use ha_control. Examples: {temperature:68}; {hvac_mode:"off"}; {entity:"hallway thermostat", temperature:70, hvac_mode:"heat"}.',
    input: z.object({
      entity: z.string().max(200).optional().describe('Thermostat, humidifier or water heater: id or name. Default: the only thermostat.'),
      temperature: z.number().min(-20).max(120).optional().describe('Target in the device\'s own unit, e.g. 68.'),
      target_temp_low: z.number().min(-20).max(120).optional().describe('With target_temp_high, for heat_cool/auto mode.'), target_temp_high: z.number().min(-20).max(120).optional(),
      hvac_mode: z.enum(['off', 'heat', 'cool', 'heat_cool', 'auto', 'dry', 'fan_only']).optional(), preset_mode: z.string().max(40).optional().describe('Preset or mode name from the device\'s own list, e.g. "eco", "away".'), fan_mode: z.string().max(40).optional().describe('e.g. "auto", "on".'),
      humidity: z.number().min(0).max(100).optional().describe('Target humidity in % (humidifier, or a thermostat that controls humidity).'), ...confirmShape,
    }),
    annotations: WR,
  }, async (a) => {
    let v: EntityView;
    if (a.entity) { const r = home.resolveTarget({ entity: a.entity }, { domains: ['climate', 'humidifier', 'water_heater'] }); if (!r.ok) return failTarget(r); const w = wrongKind(r.entities, ['climate', 'humidifier', 'water_heater'], 'a thermostat, humidifier or water heater'); if (w) return w; if (r.entities.length > 1) return failWith('ambiguous_entity', `"${a.entity}" matches ${r.entities.length} devices: ${r.entities.slice(0, 6).map((x) => `${x.entity_id} (${x.name})`).join(', ')}. Repeat with one entity id.`, { candidates: toCandidates(r.entities) }); v = r.entities[0]!; }
    else { const ents = home.all({ domain: 'climate' }); if (ents.length !== 1) return failWith(ents.length ? 'ambiguous_entity' : 'not_found', ents.length ? `There are ${ents.length} thermostats; say which in "entity": ${ents.map((x) => `${x.entity_id} (${x.name})`).join(', ')}.` : 'This home has no thermostat in Home Assistant.', { candidates: toCandidates(ents) }); v = ents[0]!; }
    const at = v.attributes ?? {}; const who = `${v.name} (${v.entity_id})`; const d = v.domain;
    if (v.state === 'unavailable') return failWith('entity_unavailable', `${who} is unavailable right now (offline), so it cannot be set. Check ha_health.`);
    const range = (n: number, lo: unknown, hi: unknown, what: string) => (Number.isFinite(Number(lo)) && Number.isFinite(Number(hi)) && lo != null && hi != null && (n < Number(lo) || n > Number(hi)) ? failWith('out_of_range', `${n} is outside what ${who} accepts for ${what}: ${lo} to ${hi}${what === 'temperature' ? String(at.temperature_unit ?? '°') : '%'}. Repeat with a value in range.`, { min: Number(lo), max: Number(hi) }) : null);
    const option = (want: string, list: unknown, what: string) => { const opts = Array.isArray(list) ? list.map(String) : []; if (!opts.length) return { err: failWith('unsupported', `${who} has no ${what}s to choose from.`) }; const m = matchOption(want, opts); return m.ok ? { value: m.value } : { err: failWith('invalid_option', `"${want}" is not a ${what} of ${who}. Options: ${m.close.join(', ')}. Repeat with one of them.`, { valid_options: m.close }) }; };
    const plan: [string, Record<string, any>, number?][] = [];
    for (const t of [a.temperature, a.target_temp_low, a.target_temp_high]) if (t !== undefined) { const bad = range(t, at.min_temp, at.max_temp, 'temperature'); if (bad) return bad; }
    if (d === 'climate') {
      if (a.hvac_mode) { if (Array.isArray(at.hvac_modes) && !at.hvac_modes.includes(a.hvac_mode)) return failWith('invalid_option', `${who} has no "${a.hvac_mode}" mode. Modes: ${at.hvac_modes.join(', ')}.`, { valid_options: at.hvac_modes }); plan.push(['set_hvac_mode', { hvac_mode: a.hvac_mode }]); }
      if ((a.target_temp_low === undefined) !== (a.target_temp_high === undefined)) return failWith('invalid_argument', 'target_temp_low and target_temp_high go together (for heat_cool or auto mode). For a single target use "temperature".');
      if (a.temperature !== undefined) plan.push(['set_temperature', { temperature: a.temperature }, 2500]);
      else if (a.target_temp_low !== undefined) plan.push(['set_temperature', { target_temp_low: a.target_temp_low, target_temp_high: a.target_temp_high }, 2500]);
      if (a.preset_mode) { const o = option(a.preset_mode, at.preset_modes, 'preset'); if (o.err) return o.err; plan.push(['set_preset_mode', { preset_mode: o.value }]); }
      if (a.fan_mode) { const o = option(a.fan_mode, at.fan_modes, 'fan mode'); if (o.err) return o.err; plan.push(['set_fan_mode', { fan_mode: o.value }]); }
      if (a.humidity !== undefined) { const bad = range(a.humidity, at.min_humidity, at.max_humidity, 'humidity'); if (bad) return bad; plan.push(['set_humidity', { humidity: a.humidity }]); }
    } else if (d === 'humidifier') {
      if (a.temperature !== undefined || a.hvac_mode || a.fan_mode) return failWith('wrong_domain', `${who} is a humidifier: it takes "humidity" and "preset_mode" (its mode). To switch it on or off use ha_control.`);
      if (a.humidity !== undefined) { const bad = range(a.humidity, at.min_humidity, at.max_humidity, 'humidity'); if (bad) return bad; plan.push(['set_humidity', { humidity: a.humidity }]); }
      if (a.preset_mode) { const o = option(a.preset_mode, at.available_modes, 'mode'); if (o.err) return o.err; plan.push(['set_mode', { mode: o.value }]); }
    } else {
      if (a.hvac_mode || a.fan_mode || a.humidity !== undefined) return failWith('wrong_domain', `${who} is a water heater: it takes "temperature" and "preset_mode" (its operation mode).`);
      if (a.temperature !== undefined) plan.push(['set_temperature', { temperature: a.temperature }, 2500]);
      if (a.preset_mode) { const o = option(a.preset_mode, at.operation_list, 'operation mode'); if (o.err) return o.err; plan.push(['set_operation_mode', { operation_mode: o.value }]); }
    }
    if (!plan.length) return failWith('invalid_argument', `Nothing to set on ${who} (now ${describe(v)}): give temperature, hvac_mode, preset_mode, fan_mode or humidity.`);
    const results = await executeBatch(home, plan.map(([service, data, settleMs]) => ({ tool: 'ha_climate', domain: d, service, entities: [v], data, ...(settleMs ? { settleMs } : {}) })), a);
    const o = actionOut(results, d === 'climate' ? 'Thermostat' : d === 'humidifier' ? 'Humidifier' : 'Water heater');
    if (d === 'climate' && a.temperature !== undefined && (a.hvac_mode ?? v.state) === 'off' && o.structuredContent.status === 'done') o.content[0].text += `\nNote: ${v.name} is off, so it will not heat or cool to ${a.temperature} until hvac_mode is set (heat, cool…).`;
    return o;
  });

  tool('ha_media', {
    title: 'Speakers and TVs',
    description: 'Control a speaker or TV: play, pause, stop, next, previous, volume_set, volume_up, volume_down, mute, unmute, select_source, play_media, shuffle, repeat, turn_on, turn_off, and join / unjoin for speaker groups. It only acts: to read what is playing use ha_get_state with attributes=true (one player) or ha_search {domain:"media_player", state:"playing"} (all of them). It changes only what the action names: no volume action and no join/unjoin unless the person asked for exactly that. play_media needs an exact URL, URI or library id; it cannot search for "some jazz". Several players share names (a speaker and its Music Assistant twin): when candidates come back, pick one by entity id. To say a message out loud use ha_notify. Examples: {entity:"media_player.example_tv", action:"select_source", source:"TV"}; {entity:"kitchen speaker", action:"pause"}; {entity:"soundbar", action:"volume_set", volume_pct:20}.',
    input: z.object({
      entity: entityRef.describe('Media player id or name ("Living Room Soundbar", "media_player.example_tv"). Several only for pause, stop, mute, unmute, turn_off.'),
      action: z.enum(['play', 'pause', 'stop', 'next', 'previous', 'volume_set', 'volume_up', 'volume_down', 'mute', 'unmute', 'select_source', 'play_media', 'shuffle', 'repeat', 'join', 'unjoin', 'turn_on', 'turn_off']),
      volume_pct: z.number().min(0).max(100).optional().describe('For volume_set: 0 to 100.'), source: z.string().max(120).optional().describe('For select_source: a source from the player\'s own list, e.g. "TV".'),
      media_content_id: z.string().max(1000).optional().describe('For play_media: what to play (a URL, URI or library id).'), media_content_type: z.string().max(60).optional().describe('For play_media, e.g. "music", "playlist". Default "music".'),
      shuffle: z.boolean().optional().describe('For shuffle: true or false.'), repeat: z.enum(['off', 'all', 'one']).optional().describe('For repeat.'),
      group_with: entityRef.optional().describe('For join: the other speakers to add to "entity"\'s group.'), ...confirmShape,
    }),
    annotations: WR,
  }, async (a) => {
    const r = home.resolveTarget({ entity: a.entity }, { domains: ['media_player'] }); if (!r.ok) return failTarget(r);
    { const w = wrongKind(r.entities, ['media_player'], 'a speaker or TV'); if (w) return w; }
    if (r.entities.length > 1 && !['pause', 'stop', 'mute', 'unmute', 'turn_off'].includes(a.action)) return failWith('ambiguous_entity', `"${[a.entity].flat().join(', ')}" matches ${r.entities.length} players, and ${a.action} acts on one. Repeat with one entity id: ${r.entities.slice(0, 8).map((v) => `${v.entity_id} (${v.name}, ${v.state})`).join('; ')}.`, { candidates: toCandidates(r.entities) });
    const p = r.entities[0]!; const who = `${p.name} (${p.entity_id})`;
    if (r.entities.length === 1 && p.state === 'unavailable') return failWith('entity_unavailable', `${who} is unavailable right now (powered off or off the network), so it cannot take ${a.action}. ha_search with domain "media_player" lists the players that are up.`);
    const data: Record<string, any> = {}; let service: string;
    switch (a.action) {
      case 'play': service = 'media_play'; break; case 'pause': service = 'media_pause'; break; case 'stop': service = 'media_stop'; break;
      case 'next': service = 'media_next_track'; break; case 'previous': service = 'media_previous_track'; break;
      case 'volume_up': case 'volume_down': case 'turn_on': case 'turn_off': case 'unjoin': service = a.action; break;
      case 'mute': case 'unmute': service = 'volume_mute'; data.is_volume_muted = a.action === 'mute'; break;
      case 'volume_set': if (a.volume_pct === undefined) return failWith('invalid_argument', `volume_set needs volume_pct (0 to 100). ${who} is at ${typeof p.attributes?.volume_level === 'number' ? Math.round(p.attributes.volume_level * 100) + '%' : 'an unknown level'} now.`); service = 'volume_set'; data.volume_level = a.volume_pct / 100; break;
      case 'select_source': {
        const list: string[] = Array.isArray(p.attributes?.source_list) ? p.attributes.source_list : [];
        if (!a.source) return failWith('invalid_argument', `select_source needs "source". Sources of ${who}: ${list.join(', ') || 'none listed'}.`, { valid_options: list });
        if (list.length) { const m = matchOption(a.source, list); if (!m.ok) return failWith('invalid_option', `"${a.source}" is not a source of ${who}. Sources: ${m.close.join(', ')}. Repeat with one of them.`, { valid_options: m.close }); data.source = m.value; } else data.source = a.source;
        service = 'select_source'; break;
      }
      case 'play_media': if (!a.media_content_id) return failWith('invalid_argument', 'play_media needs media_content_id (what to play) and usually media_content_type ("music", "playlist").'); service = 'play_media'; data.media_content_id = a.media_content_id; data.media_content_type = a.media_content_type ?? 'music'; break;
      case 'shuffle': if (a.shuffle === undefined) return failWith('invalid_argument', 'shuffle needs "shuffle": true or false.'); service = 'shuffle_set'; data.shuffle = a.shuffle; break;
      case 'repeat': if (!a.repeat) return failWith('invalid_argument', 'repeat needs "repeat": off, all or one.', { valid_options: ['off', 'all', 'one'] }); service = 'repeat_set'; data.repeat = a.repeat; break;
      default: { // join
        if (a.group_with === undefined) return failWith('invalid_argument', `join needs "group_with": the speakers to add to ${who}'s group.`);
        const g = home.resolveTarget({ entity: a.group_with }, { domains: ['media_player'] }); if (!g.ok) return failTarget(g);
        { const w = wrongKind(g.entities, ['media_player'], 'a speaker'); if (w) return w; }
        const members = g.entities.filter((v) => v.entity_id !== p.entity_id).map((v) => v.entity_id);
        if (!members.length) return failWith('invalid_argument', `group_with only names ${who} itself. Name the other speakers to add.`);
        service = 'join'; data.group_members = members;
      }
    }
    if (!ha.services.media_player?.[service]) return failWith('unsupported', `Home Assistant has no media_player.${service} service here, so ${a.action} is not available.`);
    return actionOut([await act('ha_media', 'media_player', service, r.entities, data, a, { settleMs: 2500 })], `${a.action.replace('_', ' ')}`);
  });

  tool('ha_cover', {
    title: 'Blinds, shades and garage doors',
    description: 'Open, close, stop or position a blind, shade, curtain, garage door or gate ("open the garage"; "shades halfway" = set_position 50). Garage doors and gates return a preview first: tell the person exactly what will happen, and after a clear yes repeat the identical call with confirm=true and the token. Not for door locks (ha_security). To read whether something is open use ha_get_state. Examples: {entity:"bedroom blinds", action:"close"}; {entity:"office shade", action:"set_position", position:40}; {entity:"garage door", action:"open"}.',
    input: z.object({ entity: entityRef.describe('Cover entity id ("cover.garage_door") or a name as people say it ("bedroom blinds", "garage"). One or several.'), action: z.enum(['open', 'close', 'stop', 'set_position']), position: z.number().int().min(0).max(100).optional().describe('For set_position: 0 closed … 100 open.'), ...confirmShape }),
    annotations: WR,
  }, async (a) => {
    const r = resolve({ entity: a.entity }, ['cover']); if (!r.ok) return failTarget(r);
    { const w = wrongKind(r.entities, ['cover'], 'a blind, shade or door'); if (w) return w; }
    if (a.action === 'set_position' && a.position === undefined) return failWith('invalid_argument', 'set_position needs "position": 0 (closed) to 100 (open).');
    const svc = { open: 'open_cover', close: 'close_cover', stop: 'stop_cover', set_position: 'set_cover_position' }[a.action];
    return actionOut([await act('ha_cover', 'cover', svc, r.entities, a.action === 'set_position' ? { position: a.position } : {}, a, { settleMs: 3000 })], `${a.action} cover`);
  });

  tool('ha_security', {
    title: 'Locks, alarm and siren',
    description: 'Lock or unlock a lock, arm or disarm the alarm, or sound/silence a siren. ALWAYS two steps: the first call changes nothing and returns a preview with a confirm_token; tell the person exactly what will happen, and only after a clear yes repeat the identical call with confirm=true and that token. Never confirm on your own. siren_on makes a loud noise. Examples: {entity:"front door", action:"lock"}; {entity:"home alarm", action:"arm_away"}.',
    input: z.object({
      entity: z.string().min(1).max(200).describe('The lock, alarm panel or siren: id or name.'), action: z.enum(['lock', 'unlock', 'open', 'arm_home', 'arm_away', 'arm_night', 'disarm', 'siren_on', 'siren_off']).describe('lock / unlock: a lock. open: unlatch a lock that supports it, not a garage door or gate (ha_cover). "Open the front door" from a person almost always means unlock: ask if unsure. arm_home / arm_away / arm_night / disarm: the alarm panel. siren_on / siren_off: a siren.'),
      code: z.string().max(20).optional().describe('Lock or alarm code if the device needs one. Never logged.'), ...confirmShape,
    }),
    annotations: DANGER,
  }, async (a) => {
    const dom = ['lock', 'unlock', 'open'].includes(a.action) ? 'lock' : a.action.startsWith('siren') ? 'siren' : 'alarm_control_panel';
    const r = home.resolveTarget({ entity: a.entity }, { domains: [dom] }); if (!r.ok) return failTarget(r);
    { const w = wrongKind(r.entities, [dom], dom === 'lock' ? `a lock, which "${a.action}" needs` : dom === 'siren' ? 'a siren' : `an alarm panel, which "${a.action}" needs`); if (w) return w; }
    const svc = { lock: 'lock', unlock: 'unlock', open: 'open', arm_home: 'alarm_arm_home', arm_away: 'alarm_arm_away', arm_night: 'alarm_arm_night', disarm: 'alarm_disarm', siren_on: 'turn_on', siren_off: 'turn_off' }[a.action];
    return actionOut([await act('ha_security', dom, svc, r.entities, a.code ? { code: a.code } : {}, a, { settleMs: 4000 })], a.action.replace('_', ' '));
  });

  tool('ha_automation_control', {
    title: 'Enable, disable or trigger an automation',
    description: 'Turn an automation on (enable) or off (disable), or run its actions right now (trigger). Disabling a security or alert automation comes back as a preview needing confirm. To read or change what an automation does use ha_get_automation and ha_automation_save. Examples: {automation:"porch light at dusk", action:"disable"}; {automation:"automation.morning_lights", action:"trigger"}.',
    input: z.object({ automation: z.string().min(1).max(200).describe('Automation entity id or name.'), action: z.enum(['enable', 'disable', 'trigger']), skip_condition: z.boolean().optional().describe('For trigger: run the actions even if conditions fail (default true, as in the HA UI).'), ...confirmShape }),
    annotations: WR,
  }, async (a) => {
    const r = home.resolveTarget({ entity: a.automation }, { domains: ['automation'] }); if (!r.ok) return failTarget(r);
    { const w = wrongKind(r.entities, ['automation'], 'an automation'); if (w) return w; }
    if (r.entities.length > 1) return failWith('ambiguous_entity', `"${a.automation}" matches ${r.entities.length} automations: ${r.entities.slice(0, 6).map((v) => `${v.entity_id} (${v.name})`).join(', ')}. Repeat with one entity id.`, { candidates: toCandidates(r.entities) });
    const svc = a.action === 'enable' ? 'turn_on' : a.action === 'disable' ? 'turn_off' : 'trigger';
    const o = actionOut([await act('ha_automation_control', 'automation', svc, r.entities, a.action === 'trigger' ? { skip_condition: a.skip_condition ?? true } : {}, a)], `${a.action} automation`);
    if (a.action === 'trigger' && o.structuredContent.status !== 'blocked') {
      const id = r.entities[0]!.attributes?.id; const cfg = id ? await getAutomationConfig(ha, String(id)).catch(() => null) : null;
      if (cfg && readsTrigger(cfg)) { const note = 'This automation depends on the event that starts it (trigger.…, or a blueprint that reads it), and a run by hand has no such event: those steps can fail or do nothing. To test it, cause the real event (turn the knob, press the button).'; o.content[0].text += `\nNote: ${note}`; o.structuredContent.note = note; }
    }
    return o;
  });

  tool('ha_automation_save', {
    title: 'Create or edit an automation',
    description: 'Create a new automation or replace an existing one. Use it for any automation the person describes ("turn the porch light on at sunset": find the entity with ha_search, write the config, call this) and to keep a draft from ha_automation_ideas. Pass exactly one of "config" or "yaml". To edit, read the current one with ha_get_automation first and name it in "automation". ALWAYS two steps: the first call validates with Home Assistant and returns a unified diff plus a confirm_token, changing nothing; show the diff, and after a clear yes repeat the identical call with confirm=true and the token. The previous version is backed up before any write. Example: {config:{alias:"Porch light at dusk", triggers:[{trigger:"sun", event:"sunset"}], actions:[{action:"light.turn_on", target:{entity_id:"light.example_porch"}}]}}.',
    input: z.object({
      automation: z.string().max(200).optional().describe('Existing automation to replace (entity id, config id or name). Omit to create a new one.'),
      config: z.record(z.string(), z.unknown()).optional().describe('The full automation: alias, description, triggers, conditions, actions, mode.'),
      yaml: z.string().max(60000).optional().describe('Same as config, as YAML text.'),
      confirm: confirmShape.confirm, confirm_token: confirmShape.confirm_token,
    }),
    annotations: DANGER,
  }, async (a) => {
    let existing: { id: string; alias: string; entity_id: string } | null = null;
    if (a.automation) { const f = findAutomation(home, a.automation); if ('error' in f) return fail(f.error, f.data); if (!f.id) return failWith('unsupported', `${f.alias} is defined in YAML on the Home Assistant host, so it cannot be edited from here. Create a new automation instead, or the person edits the YAML.`); existing = { id: f.id, alias: f.alias, entity_id: f.entity_id }; }
    const next = normalize(parseConfig(a));
    const id = existing?.id ?? (typeof next.id === 'string' && next.id ? String(next.id) : newAutomationId(String(next.alias ?? 'automation')));
    if (!existing && typeof next.id === 'string' && (await getAutomationConfig(ha, id))) return failWith('invalid_argument', `An automation with id ${id} already exists. To change it, pass that id in "automation"; to make a new one, leave "id" out of the config.`);
    const errs = checkShape(next); if (errs.length) return failWith('invalid_argument', `The automation is not valid: ${errs.join('; ')}. Fix the config and call again (ha_get_automation on an existing one shows the expected shape).`, { validation_errors: errs });
    const haErrs = await validateWithHa(ha, next); if (haErrs.length) return failWith('invalid_argument', `Home Assistant checked the automation and rejected it: ${haErrs.join('; ')}. Nothing was saved; fix those parts and call again.`, { validation_errors: haErrs });
    const prevCfg = existing ? await getAutomationConfig(ha, existing.id) : null;
    const beforeYaml = prevCfg ? toYaml(normalize(prevCfg)) : '';
    const stored = { ...next, id }; if (!existing) delete (stored as any).id_hint;
    const afterYaml = toYaml(normalize(stored));
    const diff = diffYaml(beforeYaml, afterYaml, String(next.alias));
    if (existing && !diff) return out(`No change: ${existing.alias} already matches this config.`, { status: 'unchanged', id }, { kind: 'diff', title: existing.alias, subtitle: 'No change', diff: afterYaml });
    const review = reviewAutomation(home, next);
    const had = new Set(prevCfg ? namesIn(prevCfg) : []); const denied = namesIn(next).filter((x) => deniedByPolicy(x) && !had.has(x));
    if (denied.length) { audit({ tool: 'ha_automation_save', result: 'blocked', action: existing ? 'automation.edit' : 'automation.create', data: { id, alias: next.alias }, error: `names entities denied by policy.json: ${denied.join(', ')}`, sensitive: true }); return failWith('blocked', `Not saved: ${denied.join(', ')} ${denied.length === 1 ? 'is' : 'are'} denied by policy.json, so an automation written from here may not use ${denied.length === 1 ? 'it' : 'them'} either. Do not retry another way.`); }
    const warnings = review.length ? `\nTell the person this first. The automation will do these without asking again:\n${review.map((x) => `- ${x}`).join('\n')}` : '';
    const bound = { op: 'automation_save', id, yaml: afterYaml, create: !existing };
    const action = existing ? 'automation.edit' : 'automation.create';
    if (!a.confirm) {
      const t = issueConfirmToken(bound);
      audit({ tool: 'ha_automation_save', result: 'preview', action, entities: existing ? [existing.entity_id] : [], data: { id, alias: next.alias }, sensitive: true });
      return out(`NOT SAVED. ${existing ? `Proposed edit to "${existing.alias}"` : `Proposed new automation "${next.alias}"`} (id ${id}); Home Assistant validated it. Show this diff to the person, and after a clear yes repeat the identical call with confirm=true and confirm_token="${t.token}" (valid 5 minutes).${warnings}\n${diff}`,
        { status: 'needs_confirmation', ok: false, requires_confirmation: true, id, create: !existing, diff, yaml: afterYaml, warnings: review, confirm_token: t.token, expires_at: t.expiresAt },
        { kind: 'diff', title: existing ? `Edit: ${existing.alias}` : `New: ${next.alias}`, subtitle: 'Not saved yet. Approve in chat to apply.', tone: 'warn', ...(review.length ? { hint: review.join(' · ').slice(0, 400) } : {}), diff });
    }
    const chk = checkConfirmToken(a.confirm_token, bound, Date.now(), false);
    if (!chk.ok) { audit({ tool: 'ha_automation_save', result: 'blocked', action, data: { id }, error: chk.error, sensitive: true }); return failWith('confirm_token_invalid', `Not saved: ${chk.error}.`, { hint: 'Call again without confirm for a fresh preview and token.' }); }
    const gate = writeGate(); if (gate) { audit({ tool: 'ha_automation_save', result: gate.status, action, data: { id }, error: gate.error, sensitive: true }); return failWith(gate.status === 'rate_limited' ? 'rate_limited' : 'read_only', `Not saved: ${gate.error}.`); }
    assertAuditWritable();
    spendConfirmToken(a.confirm_token);
    const backup = beforeYaml ? backupAutomation(id, beforeYaml) : undefined;
    const write_id = newWriteId();
    try { await saveAutomationConfig(ha, id, stored); }
    catch (e) { audit({ id: write_id, tool: 'ha_automation_save', result: 'error', action, data: { id, alias: next.alias }, error: (e as Error).message, sensitive: true, confirmed: true }); throw e; }
    audit({ id: write_id, tool: 'ha_automation_save', result: 'ok', action, entities: existing ? [existing.entity_id] : [], data: { id, alias: next.alias, backup }, before: beforeYaml ? { yaml: beforeYaml } : undefined, after: { yaml: afterYaml }, sensitive: true, confirmed: true });
    return out(`Saved. ${existing ? 'Updated' : 'Created'} automation "${next.alias}" (id ${id}).${backup ? ` Previous version backed up to ${backup}.` : ''} (write ${write_id})`, { status: 'done', id, create: !existing, write_id, backup, yaml: afterYaml, diff },
      { kind: 'diff', title: `${existing ? 'Updated' : 'Created'}: ${next.alias}`, tone: 'ok', subtitle: `id ${id}`, diff, footer: write_id });
  });

  tool('ha_automation_delete', {
    title: 'Delete an automation',
    description: 'Permanently remove an automation. ALWAYS two steps: the first call shows what would be deleted and returns a confirm_token; after the person clearly says yes, repeat with confirm=true and the token. The config is backed up on the machine this server runs on first. To only switch it off use ha_automation_control with action "disable". Example: {automation:"porch light at dusk"}.',
    input: z.object({ automation: z.string().min(1).max(200).describe('Automation entity id, config id or name.'), confirm: confirmShape.confirm, confirm_token: confirmShape.confirm_token }),
    annotations: DANGER,
  }, async (a) => {
    const f = findAutomation(home, a.automation); if ('error' in f) return fail(f.error, f.data);
    if (!f.id) return failWith('unsupported', `${f.alias} is defined in YAML on the Home Assistant host, so it cannot be deleted from here. ha_automation_control can disable it.`);
    const cfg = await getAutomationConfig(ha, f.id); if (!cfg) return failWith('not_found', `Home Assistant has no stored config for automation id ${f.id}; it may already be gone. ha_list_automations shows the current ones.`);
    const yaml = toYaml(normalize(cfg));
    const bound = { op: 'automation_delete', id: f.id, yaml };
    if (!a.confirm) {
      const t = issueConfirmToken(bound);
      audit({ tool: 'ha_automation_delete', result: 'preview', action: 'automation.delete', entities: [f.entity_id], data: { id: f.id, alias: f.alias }, sensitive: true });
      return out(`NOT DELETED. This would permanently delete automation "${f.alias}" (${f.entity_id}, id ${f.id}). Tell the person exactly that; after a clear yes repeat with confirm=true and confirm_token="${t.token}" (valid 5 minutes).\n${yaml}`,
        { status: 'needs_confirmation', ok: false, requires_confirmation: true, id: f.id, alias: f.alias, yaml, confirm_token: t.token, expires_at: t.expiresAt },
        { kind: 'confirm', title: `Delete “${f.alias}”?`, subtitle: 'Nothing deleted yet. Approve in chat to proceed.', tone: 'danger', diff: yaml });
    }
    const chk = checkConfirmToken(a.confirm_token, bound, Date.now(), false);
    if (!chk.ok) { audit({ tool: 'ha_automation_delete', result: 'blocked', action: 'automation.delete', data: { id: f.id }, error: chk.error, sensitive: true }); return failWith('confirm_token_invalid', `Not deleted: ${chk.error}.`, { hint: 'Call again without confirm for a fresh preview and token.' }); }
    const gate = writeGate(); if (gate) { audit({ tool: 'ha_automation_delete', result: gate.status, action: 'automation.delete', data: { id: f.id }, error: gate.error, sensitive: true }); return failWith(gate.status === 'rate_limited' ? 'rate_limited' : 'read_only', `Not deleted: ${gate.error}.`); }
    assertAuditWritable();
    spendConfirmToken(a.confirm_token);
    const backup = backupAutomation(f.id, yaml);
    const write_id = newWriteId();
    try { await deleteAutomationConfig(ha, f.id); }
    catch (e) { audit({ id: write_id, tool: 'ha_automation_delete', result: 'error', action: 'automation.delete', data: { id: f.id }, error: (e as Error).message, sensitive: true, confirmed: true }); throw e; }
    audit({ id: write_id, tool: 'ha_automation_delete', result: 'ok', action: 'automation.delete', entities: [f.entity_id], data: { id: f.id, alias: f.alias, backup }, before: { yaml }, sensitive: true, confirmed: true });
    return out(`Deleted automation "${f.alias}" (id ${f.id}). Backup: ${backup}. To bring it back, pass that YAML to ha_automation_save. (write ${write_id})`, { status: 'done', id: f.id, write_id, backup, yaml }, { kind: 'action', title: `Deleted: ${f.alias}`, tone: 'ok', subtitle: 'Backup kept on the server', footer: write_id });
  });

  tool('ha_undo', {
    title: 'Undo a write',
    description: 'Put entities back to the exact state recorded before one write made through this server: lights with brightness and colour, switches, covers, thermostat, volume, selects, numbers. Takes the write id from that tool result or from ha_recent_writes. It cannot unsend a notification, unpress a button, or restore an automation or a renamed entity (those results say how). Example: {write_id:"w_ab12cd"}.',
    input: z.object({ write_id: z.string().min(3).max(40).describe('The write id, as printed in the result of the change ("write …") or listed by ha_recent_writes.'), ...confirmShape }),
    annotations: WR,
  }, async (a) => {
    const w = findWrite(a.write_id); if (!w) return failWith('not_found', `There is no write "${a.write_id}" in the log. ha_recent_writes lists the latest writes with their ids.`);
    if (w.result !== 'ok' || !w.before) return failWith('unsupported', `Write ${a.write_id} (${w.action}, ${w.result === 'ok' ? 'done' : w.result}) recorded no earlier state, so there is nothing to put back.${w.result !== 'ok' ? ' It did not change anything.' : ''}`);
    if (w.action.startsWith('automation.') && (w.before as any).yaml) return failWith('unsupported', 'An automation change is undone by saving the previous version: pass the earlier YAML (in ha_recent_writes, or the backup file named in that result) to ha_automation_save.');
    if (w.action === 'registry.update') return failWith('unsupported', `A name, area or alias change is undone with ha_registry_update: call it with the previous values ${JSON.stringify(w.before).slice(0, 400)} (area_id null means area "none").`, { previous: w.before });
    const skipped: string[] = []; const steps = new Map<string, ActionRequest>();
    for (const [id, prior] of Object.entries(w.before as Record<string, any>)) {
      const v = home.view(id); if (!v) { skipped.push(`${id} (gone)`); continue; }
      const now = snapshotOf(ha.states.get(id));
      if (matchesSnapshot(now, prior, domainOf(id))) { skipped.push(domainOf(id) === 'media_player' && now?.state !== prior?.state ? `${v.name} (volume is as before; what was playing cannot be put back)` : `${v.name} (already as before)`); continue; }
      const plan = restorePlan(id, prior, now); if (!plan.length) { skipped.push(`${v.name} (cannot restore a ${domainOf(id)} or prior state was ${prior?.state})`); continue; }
      // entities that go back the same way share one call; the step number keeps "mode, then temperature" in order
      for (const [i, step] of plan.entries()) {
        const key = JSON.stringify([i, step.domain, step.service, step.data]); const same = steps.get(key);
        if (same) same.entities.push(v); else steps.set(key, { tool: 'ha_undo', domain: step.domain, service: step.service, entities: [v], data: step.data, note: `undo ${a.write_id}`, settleMs: 2500 });
      }
    }
    if (!steps.size) return out(`Nothing to undo for ${a.write_id}: ${skipped.join('; ') || 'no entities'}.`, { status: 'unchanged', skipped }, { kind: 'action', title: 'Nothing to undo', subtitle: skipped.join('; ').slice(0, 160) });
    const reqs = [...steps].sort((x, y) => JSON.parse(x[0])[0] - JSON.parse(y[0])[0]).map(([, r]) => r);
    const o = actionOut(await executeBatch(home, reqs, a), `Undo ${w.action}`);
    if (skipped.length) { o.content[0].text += `\nSkipped: ${skipped.join('; ')}`; o.structuredContent.skipped = skipped; }
    return o;
  });

  registerMoreTools(tool, home);
  return names;
}

function findAutomation(home: Home, ref: string): { entity_id: string; id: string | null; alias: string; state: string; last_triggered: string | null } | { error: string; data: Record<string, unknown> } {
  const idx = automationIndex(home.ha);
  const byId = idx.find((a) => a.id === ref || a.entity_id === ref);
  if (byId) return byId;
  const r = home.resolveTarget({ entity: ref }, { domains: ['automation'] });
  if (!r.ok) return { error: r.error, data: { error_code: r.code ?? 'entity_not_found', candidates: r.candidates, hint: r.hint ?? 'ha_list_automations lists every automation.' } };
  if (r.entities.length > 1) return { error: `"${ref}" matches ${r.entities.length} automations: ${r.entities.slice(0, 6).map((v) => `${v.entity_id} (${v.name})`).join(', ')}. Repeat with one entity id.`, data: { error_code: 'ambiguous_entity', candidates: toCandidates(r.entities) } };
  return idx.find((a) => a.entity_id === r.entities[0]!.entity_id) ?? { error: `No automation matches "${ref}". ha_list_automations lists them.`, data: { error_code: 'entity_not_found' } };
}

export function downscale(buf: Buffer, maxPx = 1280, quality = 70): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const dir = mkdtempSync(join(tmpdir(), 'ha-mcp-cam-'));
    const src = join(dir, 'in.img'), dst = join(dir, 'out.jpg');
    writeFileSync(src, buf, { mode: 0o600 });
    execFile('/usr/bin/sips', ['-Z', String(maxPx), '-s', 'format', 'jpeg', '-s', 'formatOptions', String(quality), src, '--out', dst], { timeout: 15000 }, (err) => {
      try { if (err) reject(err); else resolve(readFileSync(dst)); } finally { rmSync(dir, { recursive: true, force: true }); }
    });
  });
}

export function buildOverview(home: Home): { text: string; data: Record<string, unknown>; card: Card } {
  const ha = home.ha;
  // one pass over the cached views, bucketed by area as we go (this runs for every overview)
  type Acc = { ents: number; lights: number; lights_on: number; playing: string[]; temp: EntityView | null; occ: boolean | null; on: string[] };
  const acc = new Map<string, Acc>();
  const people: string[] = [], climate: string[] = [], playing: string[] = [], security: string[] = [];
  let total = 0, lightsAll = 0, lightsOn = 0, unavailable = 0, noArea = 0, noAreaLightsOn = 0; let weather: EntityView | undefined; let inside: EntityView | undefined;
  for (const v of home.all()) {
    if (v.category) continue;
    total++;
    const lamp = isLamp(v);
    if (lamp) { lightsAll++; if (v.state === 'on') lightsOn++; }
    if (v.state === 'unavailable') unavailable++;
    switch (v.domain) {
      case 'person': people.push(`${v.name} ${v.state === 'home' ? 'home' : v.state === 'not_home' ? 'away' : v.state}`); break;
      case 'climate': climate.push(`${v.name}: ${describe(v)}`); inside ??= v; break;
      case 'media_player': if (v.state === 'playing') playing.push(`${v.name}: ${describe(v)}`); break;
      case 'lock': case 'alarm_control_panel': security.push(`${v.name}: ${v.state}`); break;
      case 'cover': if (['garage', 'gate'].includes(v.attributes?.device_class)) security.push(`${v.name}: ${v.state}`); break;
      case 'weather': weather ??= v; break;
    }
    if (!v.area_id) { noArea++; if (lamp && v.state === 'on') noAreaLightsOn++; continue; }
    let a = acc.get(v.area_id); if (!a) { a = { ents: 0, lights: 0, lights_on: 0, playing: [], temp: null, occ: null, on: [] }; acc.set(v.area_id, a); }
    a.ents++;
    if (lamp) { a.lights++; if (v.state === 'on') a.lights_on++; }
    else if (v.domain === 'media_player') { if (v.state === 'playing') a.playing.push(`${v.name}${v.attributes?.media_title ? ` "${String(v.attributes.media_title).slice(0, 40)}"` : ''}`); }
    else if (v.domain === 'sensor') { if (!a.temp && v.attributes?.device_class === 'temperature' && v.state !== '' && !Number.isNaN(Number(v.state))) a.temp = v; }
    else if (v.domain === 'binary_sensor') { if (['occupancy', 'motion', 'presence'].includes(v.attributes?.device_class)) a.occ = a.occ || v.state === 'on'; }
    else if ((v.domain === 'switch' || v.domain === 'fan') && v.state === 'on' && a.on.length < 6) a.on.push(v.name);
  }
  const areaRows = [...ha.areas.values()].sort((a, b) => a.name.localeCompare(b.name)).filter((a) => acc.has(a.area_id)).map((a) => {
    const x = acc.get(a.area_id)!;
    return { area: a.name, area_id: a.area_id, lights_on: x.lights_on, lights: x.lights, playing: x.playing, temperature: x.temp ? `${x.temp.state}${x.temp.attributes?.unit_of_measurement ?? '°'}` : null, occupied: x.occ, on: x.on };
  });
  const lines = [
    `Home Assistant ${ha.haVersion ?? ''} · ${ha.config?.location_name ?? 'Home'} · ${new Date().toLocaleString('en-US', { timeZone: ha.config?.time_zone || undefined, weekday: 'short', hour: 'numeric', minute: '2-digit' })} · ${total} entities in ${areaRows.length} areas`,
    people.length ? `People: ${people.join(', ')}` : '', weather ? `Weather: ${describe(weather)}` : '',
    `Lights on: ${lightsOn} of ${lightsAll}`,
    ...areaRows.map((r) => `${r.area}: ${r.lights ? `${r.lights_on}/${r.lights} lights on` : 'no lights'}${r.playing.length ? ` · playing ${r.playing.join(', ')}` : ''}${r.on.length ? ` · on: ${r.on.join(', ')}` : ''}${r.temperature ? ` · ${r.temperature}` : ''}${r.occupied === null ? '' : r.occupied ? ' · occupied' : ' · empty'}`),
    noArea ? `No area: ${noArea} entities (${noAreaLightsOn} lights on)` : '',
    climate.length ? `Climate: ${climate.join('; ')}` : '', playing.length ? `Playing: ${playing.join('; ')}` : 'Nothing playing',
    security.length ? `Security: ${security.join('; ')}` : '', unavailable ? `Attention: ${unavailable} entities unavailable (ha_health for the list)` : '',
  ].filter(Boolean);
  const rows: Row[] = areaRows.map((r) => ({ label: r.area, value: r.lights ? `${r.lights_on}/${r.lights} lights` : '', sub: [r.playing.length ? `▶ ${r.playing[0]}` : '', r.on.length ? `on: ${r.on.slice(0, 2).join(', ')}` : '', r.temperature ?? '', r.occupied ? 'occupied' : ''].filter(Boolean).join(' · '), on: r.lights_on > 0 || r.playing.length > 0,
    ...(r.lights ? { bar: { pct: Math.round((r.lights_on / r.lights) * 100), kind: 'level' as const } } : {}), ...(r.playing.length ? { chip: 'playing' } : r.occupied ? { chip: 'occupied' } : {}) }));
  const ia = inside?.attributes ?? {};
  const stats: Stat[] = [{ label: 'Lights on', value: `${lightsOn}`, sub: `of ${lightsAll}` }, { label: 'Playing', value: `${playing.length}` },
    ...(inside && ia.current_temperature != null ? [{ label: 'Inside', value: `${ia.current_temperature}°`, sub: ia.temperature != null ? `set ${ia.temperature}° ${inside.state}` : inside.state }] : []),
    ...(weather?.attributes?.temperature != null ? [{ label: 'Outside', value: `${weather.attributes.temperature}°`, sub: String(weather.state).replace(/[-_]/g, ' ') }] : []),
    ...(unavailable ? [{ label: 'Offline', value: `${unavailable}`, tone: unavailable > 40 ? 'warn' as const : undefined }] : [])];
  return {
    text: lines.join('\n'),
    data: { ha_version: ha.haVersion, areas: areaRows, people, climate, playing, security, lights_on: lightsOn, lights_total: lightsAll, unavailable, entities_without_area: noArea },
    card: { kind: 'overview', title: String(ha.config?.location_name ?? 'Home'), subtitle: `${lightsOn} lights on · ${playing.length} playing`, chips: [...people, ...climate].slice(0, 4), rows, stats, tone: unavailable > 40 ? 'warn' : 'ok' },
  };
}
export { isOn };
