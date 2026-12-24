// Focused tools for what agents used to reach ha_call_service for: to-do lists, calendar, weather forecast, helpers and
// timers, the error log, entity upkeep, and messages. Reads use Home Assistant's read APIs directly; every change goes
// through executeAction, or for the entity registry (not a service) the same preview -> token -> gate -> audit steps.
import { z } from 'zod';
import { DEFAULT_TODO_LIST } from './config.js';
import { audit, assertAuditWritable, newWriteId } from './audit.js';
import { checkConfirmToken, issueConfirmToken, spendConfirmToken } from './safety.js';
import { executeAction, verdictFor, writeGate, type ActionResult } from './actions.js';
import { describe, norm, oneLine, type EntityView, type Home } from './home.js';
import { RO, WR, confirmShape, entityRef, type ToolFn } from './toolkit.js';
import { actionOut, explainHaError, failTarget, failWith, out, type Row, type TimelineItem, type ToolOut } from './cards.js';

/** Match what was said against a device's own option list: exact, then ignoring case and punctuation, then a unique partial. Never guesses between two. */
export function matchOption(want: string, options: readonly string[]): { ok: true; value: string } | { ok: false; close: string[] } {
  const exact = options.find((o) => o === want); if (exact !== undefined) return { ok: true, value: exact };
  const n = norm(want); if (!n) return { ok: false, close: options.slice(0, 30) };
  const same = options.filter((o) => norm(o) === n); if (same.length) return { ok: true, value: same[0]! };
  const has = options.filter((o) => norm(o).includes(n)); if (has.length === 1) return { ok: true, value: has[0]! }; // "night" with "Night Light" and "Movie Night" is two, so it asks
  return { ok: false, close: (has.length ? has : options).slice(0, 30) };
}
const TOOL_FOR: Record<string, string> = { light: 'ha_control', switch: 'ha_control', fan: 'ha_control', scene: 'ha_run', script: 'ha_run', climate: 'ha_climate', humidifier: 'ha_climate', water_heater: 'ha_climate', media_player: 'ha_media', cover: 'ha_cover', lock: 'ha_security', alarm_control_panel: 'ha_security', siren: 'ha_security', automation: 'ha_automation_control', todo: 'ha_todo', calendar: 'ha_calendar', weather: 'ha_weather', camera: 'ha_camera_snapshot', timer: 'ha_set_value', number: 'ha_set_value', input_number: 'ha_set_value', select: 'ha_set_value', input_select: 'ha_set_value', input_boolean: 'ha_set_value', button: 'ha_set_value', notify: 'ha_notify' };
/** An entity id skips the name search, so a tool made for one kind of device still has to check it was handed that kind. */
export function wrongKind(entities: EntityView[], allowed: readonly string[], what: string): ToolOut | null {
  const bad = entities.filter((v) => !allowed.includes(v.domain)); if (!bad.length) return null;
  const t = TOOL_FOR[bad[0]!.domain];
  return failWith('wrong_domain', `${bad.slice(0, 4).map((v) => `${v.name} (${v.entity_id})`).join(', ')} ${bad.length === 1 ? 'is' : 'are'} not ${what}. ${t ? `For a ${bad[0]!.domain.replace(/_/g, ' ')} use ${t}.` : 'ha_get_state can read it.'} Nothing changed.`, t ? { hint: `Use ${t} for this entity.` } : {});
}
const plural = (n: number, one: string, many = one + 's') => `${n} ${n === 1 ? one : many}`;
const listOr = (items: string[], max = 12) => items.slice(0, max).map((s) => `"${s}"`).join(', ') + (items.length > max ? `, … ${items.length - max} more` : '');

/** "45m", "90s", "1h30m", "0:45:00", 300 (seconds) -> HH:MM:SS, or null when it cannot be read. */
export function parseDuration(v: string | number): string | null {
  let s: number | null = null;
  if (typeof v === 'number') s = v;
  else if (/^\d+(\.\d+)?$/.test(v.trim())) s = Number(v);
  else if (/^\d{1,3}:\d{1,2}(:\d{1,2})?$/.test(v.trim())) { const p = v.trim().split(':').map(Number); s = p[0]! * 3600 + p[1]! * 60 + (p[2] ?? 0); } // H:MM or H:MM:SS, as Home Assistant reads it
  else { const re = /(\d+(?:\.\d+)?)\s*(h|hr|hrs|hours?|m|min|mins|minutes?|s|sec|secs|seconds?)/gi; let m: RegExpExecArray | null; let any = false; let t = 0; while ((m = re.exec(v))) { any = true; const u = m[2]!.toLowerCase()[0]; t += Number(m[1]) * (u === 'h' ? 3600 : u === 'm' ? 60 : 1); } if (any) s = t; }
  if (s === null || !Number.isFinite(s) || s <= 0 || s > 86400 * 7) return null;
  s = Math.round(s); const p = (n: number) => String(n).padStart(2, '0');
  return `${Math.floor(s / 3600)}:${p(Math.floor((s % 3600) / 60))}:${p(s % 60)}`;
}

const CONDITIONS: Record<string, string> = { 'clear-night': 'clear', partlycloudy: 'partly cloudy', 'lightning-rainy': 'thunderstorms', 'snowy-rainy': 'sleet', 'windy-variant': 'windy and cloudy', pouring: 'heavy rain', rainy: 'rain', snowy: 'snow', exceptional: 'severe weather' };
const condition = (c: unknown) => CONDITIONS[String(c)] ?? String(c ?? '').replace(/[-_]/g, ' ');
/** Tokens, keys and passwords must never leave in a log line. */
export const scrub = (s: string) => s
  .replace(/(:\/\/)[^/\s:@]+:[^/\s@]+@/g, '$1[redacted]@')
  .replace(/\b(Bearer|Basic)\s+[^\s"',;]+/gi, '$1 [redacted]') // before the key rule, which would otherwise take "Bearer" as the value
  .replace(/([\w.-]*(?:token|key|secret|password|passwd|passphrase|authorization|credential|cookie|session|signature|passcode|pincode|otp)\w*)(["']?\s*[=:]\s*["']?)(?!Bearer \[redacted\]|Basic \[redacted\])[^\s"'&,}]+/gi, '$1$2[redacted]')
  .replace(/\b((?:(?:alarm|access|door|lock|user|entry|security|pin)[ _-]?code|pin)["']?\s*[=:]\s*["']?)[^\s"'&,}]+/gi, '$1[redacted]') // door and alarm codes, but not "status code: 500"
  .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/g, '[redacted]')
  .replace(/\b[A-Za-z0-9_-]{40,}\b/g, '[redacted]');

interface TodoItem { uid: string; summary: string; status: 'needs_action' | 'completed'; due: string | null; description: string | null }
const TODO = { create: 1, remove: 2, update: 4, due_date: 16, due_datetime: 32, description: 64 };

export function registerMoreTools(tool: ToolFn, home: Home): void {
  const ha = home.ha;
  const tz = () => (ha.config?.time_zone as string | undefined) || undefined;
  const day = (d: Date) => d.toLocaleDateString('en-US', { timeZone: tz(), weekday: 'short', month: 'short', day: 'numeric' });
  const clock = (d: Date) => d.toLocaleTimeString('en-US', { timeZone: tz(), hour: 'numeric', minute: '2-digit' });
  const act = (toolName: string, domain: string, service: string, entities: EntityView[], data: Record<string, any>, c: { confirm?: boolean; confirm_token?: string; dry_run?: boolean }, settleMs = 1200) =>
    executeAction(home, { tool: toolName, domain, service, entities, data, confirm: c.confirm, confirm_token: c.confirm_token, dry_run: c.dry_run, settleMs });

  // ============================== to-do lists ==============================
  const readTodo = async (id: string): Promise<TodoItem[]> => {
    const r = await ha.ws<{ items?: any[] }>({ type: 'todo/item/list', entity_id: id });
    return (r?.items ?? []).map((i) => ({ uid: String(i.uid ?? ''), summary: String(i.summary ?? ''), status: i.status === 'completed' ? 'completed' : 'needs_action', due: i.due ?? null, description: i.description ?? null }));
  };
  const todoOut = (list: EntityView, items: TodoItem[], head: string, showDone: boolean, extra: Record<string, unknown> = {}): ToolOut => {
    const open = items.filter((i) => i.status === 'needs_action'), done = items.filter((i) => i.status === 'completed');
    const line = (i: TodoItem) => `[${i.status === 'completed' ? 'x' : ' '}] ${oneLine(i.summary, 255)}${i.due ? ` (due ${i.due})` : ''}${i.description ? ` | ${oneLine(i.description)}` : ''}`;
    const shown = showDone ? [...open, ...done] : open;
    const rows: Row[] = shown.slice(0, 60).map((i) => ({ label: i.summary, sub: [i.due ? `due ${i.due}` : '', i.description?.slice(0, 80) ?? ''].filter(Boolean).join(' · ') || undefined, group: i.status === 'completed' ? 'Done' : 'Open', on: i.status !== 'completed', chip: i.status === 'completed' ? 'done' : undefined, todo: { list: list.entity_id, item: i.uid || i.summary, done: i.status === 'completed' } }));
    return out(`${head}${list.name} (${list.entity_id}): ${open.length} open, ${done.length} done.\n${shown.map(line).join('\n') || 'Nothing on the list.'}${!showDone && done.length ? `\n(${done.length} done hidden; include_completed=true shows them)` : ''}`,
      { list: list.entity_id, name: list.name, open: open.length, done: done.length, items: shown, ...extra },
      { kind: 'todo', title: list.name, subtitle: `${open.length} open · ${done.length} done`, rows, empty: 'Nothing on the list.' });
  };
  tool('ha_todo', {
    title: 'To-do lists',
    description: 'Read or change a Home Assistant to-do list. The default list is the one named in HA_MCP_DEFAULT_TODO_LIST (default "Tasks"), else the only list. Use this, not ha_call_service, for anything on a list. action "list" (default) shows the items; "add" needs item (text; several at once as an array); "complete", "reopen", "update" and "remove" take the item\'s text or uid and refuse to guess between two similar items. "remove" deletes for good: prefer "complete". Examples: {} reads the default list; {action:"add", item:"Buy salt", due:"2026-12-08"}; {list:"groceries", action:"complete", item:"milk"}.',
    input: z.object({
      list: z.string().max(120).optional().describe('List name or entity id, e.g. "tasks", "groceries". Default: the configured default list.'),
      action: z.enum(['list', 'add', 'complete', 'reopen', 'update', 'remove']).default('list'),
      item: z.union([z.string().min(1).max(255), z.array(z.string().min(1).max(255)).min(1).max(20)]).optional().describe('For add: the text. Otherwise the existing item, by its text (part of it is enough if unique) or uid.'),
      rename: z.string().min(1).max(255).optional().describe('For update: the new text.'),
      due: z.string().max(40).optional().describe('For add/update: due date "YYYY-MM-DD", or date and time "YYYY-MM-DD HH:MM".'),
      description: z.string().max(1000).optional().describe('For add/update: a note on the item.'),
      include_completed: z.boolean().default(false).describe('For list: also show items already done.'),
      ...confirmShape,
    }),
    annotations: WR,
  }, async (a) => {
    const lists = home.all({ domain: 'todo' });
    if (!lists.length) return failWith('not_found', 'Home Assistant has no to-do lists. Nothing to read or change.');
    let list: EntityView;
    if (a.list) { const r = home.resolveTarget({ entity: a.list }, { domains: ['todo'] }); if (!r.ok) return failTarget(r, { valid_options: lists.map((v) => v.name) }); const w = wrongKind(r.entities, ['todo'], 'a to-do list'); if (w) return w; list = r.entities[0]!; }
    else { const d = lists.length === 1 ? lists[0]! : lists.find((v) => v.entity_id === `todo.${norm(DEFAULT_TODO_LIST).replace(/ /g, '_')}` || norm(v.name) === norm(DEFAULT_TODO_LIST)); if (!d) return failWith('invalid_argument', `Say which list in "list": ${listOr(lists.map((v) => v.name))}.`, { valid_options: lists.map((v) => v.name), candidates: lists.map((v) => ({ entity_id: v.entity_id, name: v.name, area: v.area, state: v.state, score: 0 })) }); list = d; }
    if (list.state === 'unavailable') return failWith('entity_unavailable', `${list.name} (${list.entity_id}) is unavailable right now, so its items cannot be read. Try again later or check ha_health.`);
    const feat = Number(list.attributes?.supported_features ?? 127);
    if (a.action === 'list') return todoOut(list, await readTodo(list.entity_id), '', a.include_completed);
    const refs = a.item === undefined ? [] : Array.isArray(a.item) ? a.item : [a.item];
    if (!refs.length) return failWith('invalid_argument', `"${a.action}" needs "item": ${a.action === 'add' ? 'the text to add' : 'the text or uid of an item on the list (ha_todo with no action lists them)'}.`);
    if ((a.action === 'update' || a.action === 'reopen') && refs.length > 1) return failWith('invalid_argument', `"${a.action}" takes one item per call.`);
    if (a.action === 'update' && a.rename === undefined && a.due === undefined && a.description === undefined) return failWith('invalid_argument', 'update needs at least one of rename, due, description.');
    const need = a.action === 'add' ? TODO.create : a.action === 'remove' ? TODO.remove : TODO.update;
    if (!(feat & need)) return failWith('unsupported', `${list.name} does not allow "${a.action}" (the integration behind it is read-only for that). Nothing changed.`);
    const dueData: Record<string, any> = {};
    if (a.due !== undefined) {
      const d = a.due.trim();
      if (/^\d{4}-\d\d-\d\d$/.test(d)) { if (!(feat & TODO.due_date)) return failWith('unsupported', `${list.name} does not support due dates. Leave "due" out.`); dueData.due_date = d; }
      else if (/^\d{4}-\d\d-\d\d[ T]\d\d:\d\d(:\d\d)?$/.test(d)) { if (!(feat & TODO.due_datetime)) return failWith('unsupported', `${list.name} does not support a due time, only a date. Pass due as "YYYY-MM-DD".`); dueData.due_datetime = d.replace('T', ' ') + (d.length === 16 ? ':00' : ''); }
      else return failWith('invalid_argument', `Cannot read due "${a.due}". Use "YYYY-MM-DD" or "YYYY-MM-DD HH:MM".`);
    }
    if (a.description !== undefined && !(feat & TODO.description)) return failWith('unsupported', `${list.name} does not support notes on items. Leave "description" out.`);
    const results: ActionResult[] = [];
    if (a.action === 'add') {
      for (const text of refs) results.push(await act('ha_todo', 'todo', 'add_item', [list], { item: text, ...dueData, ...(a.description !== undefined ? { description: a.description } : {}) }, a));
    } else {
      const items = await readTodo(list.entity_id);
      const wantStatus = a.action === 'complete' ? 'needs_action' : a.action === 'reopen' ? 'completed' : null;
      const picked: TodoItem[] = [];
      for (const ref of refs) {
        const pool = wantStatus ? items.filter((i) => i.status === wantStatus) : items;
        const byUid = pool.find((i) => i.uid && i.uid === ref);
        const n = norm(ref);
        const exact = pool.filter((i) => norm(i.summary) === n);
        const part = exact.length ? exact : pool.filter((i) => n && norm(i.summary).includes(n));
        const hit = byUid ?? (part.length === 1 || (part.length > 1 && exact.length === part.length) ? part[0] : undefined);
        if (!hit) {
          const other = wantStatus ? items.find((i) => i.status !== wantStatus && norm(i.summary) === n) : undefined;
          if (other) return failWith('invalid_argument', `"${other.summary}" is already ${a.action === 'complete' ? 'done' : 'open'} on ${list.name}. Nothing changed.`, { list: list.entity_id });
          const opts = (part.length ? part : pool).map((i) => i.summary);
          return failWith(part.length > 1 ? 'ambiguous_entity' : 'not_found', part.length > 1 ? `"${ref}" matches ${part.length} items on ${list.name}: ${listOr(opts)}. Repeat with the full text of one.` : `No ${wantStatus === 'needs_action' ? 'open ' : wantStatus === 'completed' ? 'completed ' : ''}item matches "${ref}" on ${list.name}. ${opts.length ? `Items: ${listOr(opts)}.` : 'The list is empty.'}`, { list: list.entity_id, valid_options: opts.slice(0, 30) });
        }
        picked.push(hit);
      }
      if (a.action === 'remove') results.push(await act('ha_todo', 'todo', 'remove_item', [list], { item: picked.map((i) => i.uid || i.summary) }, a));
      else for (const it of picked) {
        const data: Record<string, any> = { item: it.uid || it.summary };
        if (a.action === 'complete') data.status = 'completed'; else if (a.action === 'reopen') data.status = 'needs_action';
        else { if (a.rename !== undefined) data.rename = a.rename; Object.assign(data, dueData); if (a.description !== undefined) data.description = a.description; }
        results.push(await act('ha_todo', 'todo', 'update_item', [list], data, a));
      }
    }
    if (results.some((r) => r.status !== 'done')) return actionOut(results, `${a.action} to-do`);
    const verb = { add: 'Added', complete: 'Completed', reopen: 'Reopened', update: 'Updated', remove: 'Removed' }[a.action];
    return todoOut(home.view(list.entity_id) ?? list, await readTodo(list.entity_id), `${verb} ${listOr(refs)}. `, false, { status: 'done', write_ids: results.map((r) => r.write_id) });
  });

  // ============================== calendar ==============================
  tool('ha_calendar', {
    title: 'Calendar events',
    description: 'Upcoming events from the calendars Home Assistant knows (read only), in time order. Default: every calendar, from now, 7 days. Use it for "what is on this week", "when is bin collection". It cannot create events. Examples: {} for the next week; {days:1} for today; {start:"2026-12-10", days:3, query:"bin"}.',
    input: z.object({
      calendar: z.string().max(120).optional().describe('Calendar name or entity id. Default: all calendars.'),
      start: z.string().max(40).optional().describe('"today", "tomorrow", a date "YYYY-MM-DD" or an ISO time. Default: now.'),
      days: z.number().int().min(1).max(60).default(7).describe('How many days ahead from start.'),
      query: z.string().max(80).optional().describe('Only events whose title, place or notes contain these words.'),
    }),
    annotations: RO,
  }, async (a) => {
    let cals = home.all({ domain: 'calendar' });
    if (!cals.length) return failWith('not_found', 'Home Assistant has no calendars set up, so there are no events to read.');
    if (a.calendar) { const r = home.resolveTarget({ entity: a.calendar }, { domains: ['calendar'] }); if (!r.ok) return failTarget(r, { valid_options: cals.map((v) => v.name) }); const w = wrongKind(r.entities, ['calendar'], 'a calendar'); if (w) return w; cals = r.entities; }
    let s: Date;
    const st = (a.start ?? '').trim().toLowerCase();
    if (!st || st === 'now') s = new Date();
    else if (st === 'today' || st === 'tomorrow') { s = new Date(); s.setHours(0, 0, 0, 0); if (st === 'tomorrow') s.setDate(s.getDate() + 1); }
    else { s = new Date(/^\d{4}-\d\d-\d\d$/.test(st) ? `${st}T00:00:00` : a.start!); if (Number.isNaN(s.getTime())) return failWith('invalid_argument', `Cannot read start "${a.start}". Use "today", "tomorrow", "YYYY-MM-DD" or an ISO time.`); }
    const e = new Date(s.getTime() + a.days * 86400_000);
    const events: { calendar: string; summary: string; start: string; end: string; all_day: boolean; location: string | null; description: string | null }[] = [];
    const failed: string[] = [];
    for (const c of cals) {
      const r = await ha.rest('GET', `/api/calendars/${c.entity_id}?start=${encodeURIComponent(s.toISOString())}&end=${encodeURIComponent(e.toISOString())}`, undefined, { timeoutMs: 20000 });
      if (!r.ok || !Array.isArray(r.json)) { failed.push(c.name); continue; }
      for (const ev of r.json as any[]) events.push({ calendar: c.name, summary: String(ev.summary ?? '(no title)'), start: String(ev.start?.dateTime ?? ev.start?.date ?? ''), end: String(ev.end?.dateTime ?? ev.end?.date ?? ''), all_day: !ev.start?.dateTime, location: ev.location || null, description: ev.description ? String(ev.description).slice(0, 300) : null });
    }
    if (failed.length === cals.length) return failWith('ha_error', `Home Assistant could not read ${listOr(failed)} just now. Try again in a moment; ha_error_log may show why.`);
    const q = norm(a.query ?? '');
    const at = (x: { start: string; all_day: boolean }) => new Date(x.all_day ? `${x.start}T00:00:00` : x.start);
    const list = events.filter((x) => !q || norm(`${x.summary} ${x.location ?? ''} ${x.description ?? ''}`).includes(q)).sort((x, y) => at(x).getTime() - at(y).getTime());
    const when = (x: (typeof list)[number]) => (x.all_day ? 'all day' : `${clock(new Date(x.start))} to ${clock(new Date(x.end))}`);
    const span = `${day(s)} to ${day(new Date(e.getTime() - 1))}`;
    const rows: Row[] = list.slice(0, 60).map((x) => ({ label: x.summary, value: when(x), sub: [x.location, cals.length > 1 ? x.calendar : '', x.description?.slice(0, 90)].filter(Boolean).join(' · ') || undefined, group: day(at(x)) }));
    return out(`${plural(list.length, 'event')} ${span}${a.query ? ` matching "${a.query}"` : ''}${failed.length ? ` (could not read ${failed.join(', ')})` : ''}.\n` + list.map((x) => `${day(at(x))} | ${when(x)} | ${oneLine(x.summary, 200)}${x.location ? ` @ ${oneLine(x.location)}` : ''}${cals.length > 1 ? ` | ${x.calendar}` : ''}${x.description ? ` | ${oneLine(x.description, 140)}` : ''}`).join('\n'),
      { start: s.toISOString(), end: e.toISOString(), count: list.length, events: list, calendars: cals.map((c) => c.entity_id), ...(failed.length ? { unreadable: failed } : {}) },
      { kind: 'calendar', title: cals.length === 1 ? cals[0]!.name : 'Calendar', subtitle: `${plural(list.length, 'event')} · ${span}`, rows, empty: 'Nothing scheduled in this window.' });
  });

  // ============================== weather ==============================
  tool('ha_weather', {
    title: 'Weather and forecast',
    description: 'Current conditions and the forecast from Home Assistant\'s weather entity (read only). type "daily" (default, about a week), "hourly" (default next 12 hours) or "twice_daily". Use it for "will it rain tomorrow", "how cold tonight"; for the temperature inside use ha_overview or ha_get_state. Examples: {}; {type:"hourly", count:24}.',
    input: z.object({
      entity: z.string().max(120).optional().describe('Weather entity name or id when there is more than one.'),
      type: z.enum(['daily', 'hourly', 'twice_daily']).default('daily'),
      count: z.number().int().min(1).max(48).optional().describe('How many forecast steps. Default 7 days or 12 hours.'),
    }),
    annotations: RO,
  }, async (a) => {
    const all = home.all({ domain: 'weather' });
    if (!all.length) return failWith('not_found', 'Home Assistant has no weather entity, so there is no forecast to read.');
    let w = all[0]!;
    if (a.entity) { const r = home.resolveTarget({ entity: a.entity }, { domains: ['weather'] }); if (!r.ok) return failTarget(r); const k = wrongKind(r.entities, ['weather'], 'a weather entity'); if (k) return k; w = r.entities[0]!; }
    const at = w.attributes ?? {}; const tu = String(at.temperature_unit ?? '°');
    const feat = Number(at.supported_features ?? 0);
    const offered = [feat & 1 ? 'daily' : '', feat & 2 ? 'hourly' : '', feat & 4 ? 'twice_daily' : ''].filter(Boolean);
    const now = [condition(w.state), at.temperature != null ? `${at.temperature}${tu}` : '', at.humidity != null ? `humidity ${at.humidity}%` : '', at.wind_speed != null ? `wind ${at.wind_speed} ${at.wind_speed_unit ?? ''}`.trim() : ''].filter(Boolean).join(', ');
    let fc: any[] = []; let note = '';
    if (w.state === 'unavailable') note = 'The weather service is unavailable right now, so there is no forecast.';
    else if (!ha.subscribeOnce) note = 'This connection cannot read forecasts; only current conditions are shown.';
    else if (feat && !offered.includes(a.type)) return failWith('invalid_option', `${w.name} has no ${a.type} forecast. Available: ${offered.join(', ') || 'none'}. Repeat with one of those in "type".`, { valid_options: offered });
    else {
      try { const r = await ha.subscribeOnce<{ forecast?: any[] }>({ type: 'weather/subscribe_forecast', entity_id: w.entity_id, forecast_type: a.type }); fc = Array.isArray(r?.forecast) ? r.forecast : []; }
      catch (e) { const msg = String((e as any)?.message ?? e); if (/not support/i.test(msg)) return failWith('invalid_option', `${w.name} has no ${a.type} forecast. Try type "daily" or "hourly".`, { valid_options: ['daily', 'hourly', 'twice_daily'].filter((t) => t !== a.type) }); note = `The forecast could not be read just now (${explainHaError(msg).help})`; }
    }
    const n = a.count ?? (a.type === 'hourly' ? 12 : 7);
    const steps = fc.slice(0, n).map((f) => ({ time: String(f.datetime ?? ''), condition: condition(f.condition), high: f.temperature ?? null, low: f.templow ?? null, precipitation: f.precipitation ?? null, precipitation_probability: f.precipitation_probability ?? null, wind_speed: f.wind_speed ?? null, humidity: f.humidity ?? null, is_daytime: f.is_daytime }));
    const label = (x: (typeof steps)[number]) => { const d = new Date(x.time); return a.type === 'hourly' ? `${d.toLocaleDateString('en-US', { timeZone: tz(), weekday: 'short' })} ${d.toLocaleTimeString('en-US', { timeZone: tz(), hour: 'numeric' })}` : `${day(d)}${a.type === 'twice_daily' ? (x.is_daytime === false ? ' night' : ' day') : ''}`; };
    const temp = (x: (typeof steps)[number]) => (x.low != null && x.high != null ? `${x.high}° / ${x.low}°` : x.high != null ? `${x.high}°` : '');
    const wet = (x: (typeof steps)[number]) => [x.precipitation_probability != null && x.precipitation_probability > 0 ? `${x.precipitation_probability}% chance` : '', x.precipitation ? `${x.precipitation} ${at.precipitation_unit ?? ''}`.trim() : ''].filter(Boolean).join(', ');
    const temps = steps.flatMap((x) => [x.high, x.low]).filter((v): v is number => typeof v === 'number');
    const lo = Math.min(...temps), hi = Math.max(...temps);
    const rows: Row[] = steps.map((x) => ({ label: label(x), value: temp(x), sub: [x.condition, wet(x), x.wind_speed != null ? `wind ${x.wind_speed}` : ''].filter(Boolean).join(' · '), chip: x.condition, ...(typeof x.high === 'number' && hi > lo ? { bar: { pct: Math.round(((x.high - lo) / (hi - lo)) * 100), kind: 'temperature' as const } } : {}) }));
    return out(`${w.name} now: ${now}.\n${steps.length ? `${a.type === 'hourly' ? 'Hourly' : a.type === 'daily' ? 'Daily' : 'Twice-daily'} forecast (high / low ${tu}):\n` + steps.map((x) => `${label(x)} | ${temp(x)} | ${x.condition}${wet(x) ? ` | ${wet(x)}` : ''}`).join('\n') : note || 'No forecast steps came back.'}`,
      { entity_id: w.entity_id, current: { condition: condition(w.state), temperature: at.temperature ?? null, temperature_unit: tu, humidity: at.humidity ?? null, wind_speed: at.wind_speed ?? null, wind_speed_unit: at.wind_speed_unit ?? null }, forecast_type: a.type, forecast: steps, ...(note ? { note } : {}) },
      { kind: 'weather', title: w.name === 'Home' ? 'Weather' : w.name, subtitle: now, rows, empty: note || 'No forecast available.',
        stats: [{ label: 'Now', value: at.temperature != null ? `${at.temperature}${tu}` : '–', sub: condition(w.state) }, ...(at.humidity != null ? [{ label: 'Humidity', value: `${at.humidity}%` }] : []), ...(at.wind_speed != null ? [{ label: 'Wind', value: `${at.wind_speed}`, sub: String(at.wind_speed_unit ?? '') }] : [])] });
  });

  // ============================== helpers, numbers, selects, timers, buttons ==============================
  const VALUE_DOMAINS = ['input_number', 'number', 'input_select', 'select', 'input_text', 'text', 'input_datetime', 'input_boolean', 'timer', 'counter', 'button', 'input_button'];
  tool('ha_set_value', {
    title: 'Helpers, numbers, selects, timers and buttons',
    description: 'Set a helper or a device setting: a number (number, input_number), a choice (select, input_select), text, a date/time helper, a yes/no helper; start, pause, cancel or finish a timer; step or reset a counter; press a button. The helper, timer or button must already exist (ha_search {domain:"timer"} lists timers); this tool cannot create one. What "value" means follows the entity. Numbers are checked against the entity\'s min, max and step, and choices against its option list, before anything is sent. Not for lights, switches, thermostats or speakers (ha_control, ha_climate, ha_media). Buttons that restart or reset a device, and settings on cameras or alarm gear, come back as a preview needing confirm. Examples: {entity:"Announce Volume", value:0.4}; {entity:"Den Mode", value:"Watching TV"}; {entity:"Kitchen Override", action:"start", value:"45m"}; {entity:"Dryer Delayed start", value:2}.',
    input: z.object({
      entity: z.string().min(1).max(200).describe('The helper, number, select, timer, counter or button: entity id or name.'),
      value: z.union([z.string().max(500), z.number(), z.boolean()]).optional().describe('Number, option text, text, "HH:MM" / "YYYY-MM-DD" / "YYYY-MM-DD HH:MM", true/false, or a timer duration ("45m", "0:45:00").'),
      action: z.enum(['set', 'press', 'start', 'pause', 'cancel', 'finish', 'increment', 'decrement', 'reset']).optional().describe('Only needed for timers (start, pause, cancel, finish) and counters (increment, decrement, reset). Default: set the value, or press for a button.'),
      ...confirmShape,
    }),
    annotations: WR,
  }, async (a) => {
    const r = home.resolveTarget({ entity: a.entity }, { domains: VALUE_DOMAINS });
    if (!r.ok) return failTarget(r);
    const wk = wrongKind(r.entities, VALUE_DOMAINS, 'a helper, number, select, timer, counter or button'); if (wk) return wk;
    if (r.entities.length > 1) return failWith('ambiguous_entity', `"${a.entity}" matches ${r.entities.length} entities; ha_set_value changes one at a time. Repeat with one entity id.`, { candidates: r.entities.slice(0, 8).map((v) => ({ entity_id: v.entity_id, name: v.name, area: v.area, state: v.state, score: 0 })) });
    const v = r.entities[0]!; const at = v.attributes ?? {}; const d = v.domain;
    const who = `${v.name} (${v.entity_id})`;
    if (v.state === 'unavailable') return failWith('entity_unavailable', `${who} is unavailable right now (its device is offline), so it cannot be changed. Check ha_health.`);
    const go = async (service: string, data: Record<string, any>, title: string) => actionOut([await act('ha_set_value', d, service, [v], data, a)], title);
    const needValue = () => failWith('invalid_argument', `${who} is a ${d.replace('_', ' ')}: pass "value". It is now ${describe(v)}.`);
    switch (d) {
      case 'number': case 'input_number': {
        if (a.value === undefined) return needValue();
        const n = Number(a.value);
        if (typeof a.value === 'boolean' || !Number.isFinite(n) || a.value === '') return failWith('invalid_argument', `${who} takes a number; got "${a.value}". Range ${at.min} to ${at.max}${at.unit_of_measurement ? ' ' + at.unit_of_measurement : ''}.`);
        const lo = Number(at.min), hi = Number(at.max), step = Number(at.step);
        if ((Number.isFinite(lo) && n < lo) || (Number.isFinite(hi) && n > hi)) return failWith('out_of_range', `${n} is outside what ${who} accepts: ${lo} to ${hi}${at.unit_of_measurement ? ' ' + at.unit_of_measurement : ''}${step ? `, in steps of ${step}` : ''}. It is now ${v.state}. Repeat with a value in range.`, { min: lo, max: hi, step: step || null, current: Number(v.state) });
        let val = n;
        if (Number.isFinite(step) && step > 0 && Number.isFinite(lo)) val = Math.min(Number.isFinite(hi) ? hi : Infinity, Math.round((lo + Math.round((n - lo) / step) * step) * 1e6) / 1e6);
        return go('set_value', { value: val }, `Set ${v.name}`);
      }
      case 'select': case 'input_select': {
        const opts: string[] = Array.isArray(at.options) ? at.options.map(String) : [];
        if (a.value === undefined) return failWith('invalid_argument', `${who} is a choice: pass one option in "value". Options: ${listOr(opts, 30) || 'none offered right now'}. It is now "${v.state}".`, { valid_options: opts });
        if (!opts.length) return failWith('unsupported', `${who} offers no options right now, so nothing can be selected.`);
        const m = matchOption(String(a.value), opts);
        if (!m.ok) return failWith('invalid_option', `"${a.value}" is not an option of ${who}. Options: ${listOr(m.close, 30)}. Repeat with one of them.`, { valid_options: m.close, current: v.state });
        return go('select_option', { option: m.value }, `Set ${v.name}`);
      }
      case 'input_text': case 'text': {
        if (a.value === undefined) return needValue();
        const s = String(a.value); const min = Number(at.min ?? 0), max = Number(at.max ?? 255);
        if (s.length < min || s.length > max) return failWith('out_of_range', `${who} takes text of ${min} to ${max} characters; got ${s.length}.`, { min, max });
        if (at.pattern) { let ok = true; try { ok = new RegExp(`^(?:${at.pattern})$`).test(s); } catch { /* an unreadable pattern is Home Assistant's to enforce */ } if (!ok) return failWith('invalid_argument', `${who} only accepts text matching the pattern ${at.pattern}.`); }
        return go('set_value', { value: s }, `Set ${v.name}`);
      }
      case 'input_datetime': {
        if (a.value === undefined) return needValue();
        const s = String(a.value).trim().replace('T', ' ');
        const hasDate = at.has_date !== false, hasTime = at.has_time !== false;
        const dm = /^(\d{4}-\d\d-\d\d)$/.exec(s), tm = /^(\d{1,2}:\d\d(?::\d\d)?)$/.exec(s), dt = /^(\d{4}-\d\d-\d\d) (\d{1,2}:\d\d(?::\d\d)?)$/.exec(s);
        const want = hasDate && hasTime ? '"YYYY-MM-DD HH:MM"' : hasDate ? '"YYYY-MM-DD"' : '"HH:MM"';
        if (hasDate && hasTime && dt) return go('set_datetime', { datetime: `${dt[1]} ${dt[2]!.length <= 5 ? dt[2] + ':00' : dt[2]}` }, `Set ${v.name}`);
        if (hasDate && !hasTime && dm) return go('set_datetime', { date: dm[1] }, `Set ${v.name}`);
        if (hasTime && !hasDate && tm) return go('set_datetime', { time: tm[1]!.length <= 5 ? tm[1] + ':00' : tm[1] }, `Set ${v.name}`);
        return failWith('invalid_argument', `${who} takes ${want}; got "${a.value}".`);
      }
      case 'input_boolean': {
        const s = String(a.value).toLowerCase();
        const on = ['true', 'on', 'yes', '1'].includes(s) ? true : ['false', 'off', 'no', '0'].includes(s) ? false : null;
        if (on === null) return failWith('invalid_argument', `${who} is a yes/no helper: pass value true or false (it is ${v.state}).`, { valid_options: ['true', 'false'] });
        return go(on ? 'turn_on' : 'turn_off', {}, `Set ${v.name}`);
      }
      case 'timer': {
        const act2 = a.action && a.action !== 'set' ? a.action : a.value !== undefined ? 'start' : undefined;
        if (!act2 || !['start', 'pause', 'cancel', 'finish'].includes(act2)) return failWith('invalid_argument', `${who} is a timer (${v.state}): pass action start, pause, cancel or finish. start takes an optional duration in "value", e.g. "45m"; default ${at.duration ?? 'its own duration'}.`, { valid_options: ['start', 'pause', 'cancel', 'finish'] });
        if (act2 !== 'start' && v.state === 'idle') return failWith('invalid_argument', `${who} is not running, so there is nothing to ${act2}. Start it with action "start".`);
        const data: Record<string, any> = {};
        if (act2 === 'start' && a.value !== undefined && typeof a.value !== 'boolean') { const dur = parseDuration(a.value); if (!dur) return failWith('invalid_argument', `Cannot read duration "${a.value}". Use "45m", "1h30m", "90s" or "H:MM:SS".`); data.duration = dur; }
        return go(act2, data, `${act2} timer`);
      }
      case 'counter': {
        const act2 = a.action && a.action !== 'set' ? a.action : undefined;
        if (act2 && ['increment', 'decrement', 'reset'].includes(act2)) return go(act2, {}, `${act2} ${v.name}`);
        const n = Number(a.value);
        if (a.value === undefined || typeof a.value === 'boolean' || !Number.isInteger(n)) return failWith('invalid_argument', `${who} is a counter (now ${v.state}): pass action increment, decrement or reset, or a whole number in "value".`, { valid_options: ['increment', 'decrement', 'reset'] });
        if ((at.minimum != null && n < at.minimum) || (at.maximum != null && n > at.maximum)) return failWith('out_of_range', `${n} is outside ${who}'s range ${at.minimum ?? '−∞'} to ${at.maximum ?? '∞'}.`, { min: at.minimum ?? null, max: at.maximum ?? null });
        return go('set_value', { value: n }, `Set ${v.name}`);
      }
      default: { // button, input_button
        if (a.value !== undefined || (a.action && a.action !== 'press')) return failWith('invalid_argument', `${who} is a button: it can only be pressed. Call with just the entity (or action "press").`);
        const res = await act('ha_set_value', d, 'press', [v], {}, a);
        if (res.status === 'done') res.summary = `Done. Pressed ${who}. A press cannot be undone. (write ${res.write_id})`;
        return actionOut([res], `Press ${v.name}`);
      }
    }
  });

  // ============================== error log ==============================
  tool('ha_error_log', {
    title: 'Home Assistant error log',
    description: 'Recent errors and warnings Home Assistant logged about itself and its integrations (read only), newest first, one line each, without stack traces. Use it after ha_get_state and ha_logbook have shown that a command was sent and nothing happened, when an integration looks broken, or when another tool said Home Assistant refused something. For what happened in the house (lights, doors, who triggered what) use ha_logbook instead. Examples: {}; {query:"zha"}; {level:"error", limit:30}.',
    input: z.object({
      level: z.enum(['all', 'error', 'warning']).default('all').describe('"error" = errors and critical only; "warning" = warnings only.'),
      query: z.string().max(80).optional().describe('Only entries mentioning this, e.g. an integration name ("hue", "reolink").'),
      limit: z.number().int().min(1).max(50).default(15),
    }),
    annotations: RO,
  }, async (a) => {
    type Entry = { at: string; level: string; integration: string; message: string; count: number; first_seen?: string; has_traceback?: boolean };
    let entries: Entry[] = []; let source = 'system_log';
    const integ = (name: string, src?: unknown) => { const s = `${name} ${Array.isArray(src) ? src[0] : ''}`; const m = /(?:custom_)?components[./]([a-z0-9_]+)/.exec(s); return m ? m[1]! : name.split('.').slice(0, 2).join('.') || 'core'; };
    try {
      const list = await ha.ws<any[]>({ type: 'system_log/list' });
      entries = (Array.isArray(list) ? list : []).map((x) => ({ at: new Date(Number(x.timestamp) * 1000).toISOString(), level: String(x.level ?? 'ERROR').toUpperCase(), integration: integ(String(x.name ?? ''), x.source), message: scrub(String(Array.isArray(x.message) ? x.message[0] ?? '' : x.message ?? '').split('\n')[0]!).slice(0, 300), count: Number(x.count ?? 1), first_seen: x.first_occurred ? new Date(Number(x.first_occurred) * 1000).toISOString() : undefined, has_traceback: !!x.exception || undefined }));
    } catch {
      // older cores or a limited token: fall back to the plain log file and keep only its error and warning lines
      source = 'error_log';
      const r = await ha.rest('GET', '/api/error_log', undefined, { timeoutMs: 20000 });
      if (!r.ok) return failWith(r.status === 401 || r.status === 403 ? 'unauthorized' : 'ha_error', `Home Assistant would not hand over its log (HTTP ${r.status}). ${r.status === 401 || r.status === 403 ? 'The server\'s account is not allowed to read it; tell the person.' : 'Try again in a moment.'}`);
      for (const line of String(r.text ?? '').split('\n')) { const m = /^(\d{4}-\d\d-\d\d[ T]\d\d:\d\d:\d\d)\S*\s+(ERROR|WARNING|CRITICAL)\s+\([^)]*\)\s+\[([^\]]+)\]\s+(.*)$/.exec(line); if (m) entries.push({ at: new Date(m[1]!.replace(' ', 'T')).toISOString(), level: m[2]!, integration: integ(m[3]!), message: scrub(m[4]!).slice(0, 300), count: 1 }); }
    }
    const q = (a.query ?? '').toLowerCase();
    const all = entries.filter((x) => (a.level === 'all' || (a.level === 'error' ? x.level !== 'WARNING' : x.level === 'WARNING')) && (!q || `${x.integration} ${x.message}`.toLowerCase().includes(q))).sort((x, y) => y.at.localeCompare(x.at));
    const shown = all.slice(0, a.limit);
    const errs = all.filter((x) => x.level !== 'WARNING').length;
    const timeline: TimelineItem[] = shown.map((x) => ({ at: x.at, label: x.integration, value: x.message + (x.count > 1 ? ` (×${x.count})` : ''), tone: x.level === 'WARNING' ? 'warn' : 'danger' }));
    return out(all.length ? `${plural(errs, 'error')} and ${plural(all.length - errs, 'warning')}${a.query ? ` mentioning "${a.query}"` : ''} in Home Assistant's log${all.length > shown.length ? `; newest ${shown.length} shown` : ''}.\n` + shown.map((x) => `${x.at.slice(0, 16).replace('T', ' ')}Z | ${x.level} | ${x.integration} | ${x.message}${x.count > 1 ? ` (×${x.count})` : ''}`).join('\n') : `No ${a.level === 'all' ? 'errors or warnings' : a.level + 's'}${a.query ? ` mentioning "${a.query}"` : ''} in Home Assistant's log since it last started.`,
      { count: all.length, errors: errs, warnings: all.length - errs, entries: shown, source },
      { kind: 'timeline', title: 'Home Assistant log', subtitle: `${plural(errs, 'error')} · ${plural(all.length - errs, 'warning')}`, tone: errs ? 'warn' : 'ok', timeline, empty: 'No errors or warnings logged.' });
  });

  // ============================== entity upkeep ==============================
  tool('ha_registry_update', {
    title: 'Rename an entity, set its area or aliases',
    description: 'Housekeeping on Home Assistant\'s own records: give an entity a clearer name, put it in an area (many have none; ha_search with area "none" lists them), or add spoken aliases. It changes how the entity is shown and found everywhere in Home Assistant, not what the device does. ALWAYS two steps: the first call changes nothing and returns exactly what would change plus a confirm_token; show that to the person, and after a clear yes repeat the identical call with confirm=true and the token. Several entities may be moved to one area in a single call; a rename takes one entity. Examples: {entity:"light.bulb_3", name:"Hallway Lamp", area:"Bedroom"}; {entity:["sensor.a","sensor.b"], area:"Office"}; {entity:"light.patio_string", add_aliases:["string lights"]}.',
    input: z.object({
      entity: entityRef,
      name: z.string().max(120).optional().describe('New display name. An empty string goes back to the device\'s own default name.'),
      area: z.string().max(80).optional().describe('Area name to put the entity in, or "none" to take it out of its area.'),
      add_aliases: z.array(z.string().min(1).max(80)).max(10).optional().describe('Other names people say for it.'),
      remove_aliases: z.array(z.string().min(1).max(80)).max(10).optional(),
      confirm: confirmShape.confirm, confirm_token: confirmShape.confirm_token,
    }),
    annotations: WR,
  }, async (a) => {
    const r = home.resolveTarget({ entity: a.entity });
    if (!r.ok) return failTarget(r);
    if (a.name === undefined && a.area === undefined && !a.add_aliases?.length && !a.remove_aliases?.length) return failWith('invalid_argument', 'Nothing to change: pass at least one of name, area, add_aliases, remove_aliases.');
    if (r.entities.length > 30) return failWith('invalid_argument', `That is ${r.entities.length} entities; ha_registry_update takes at most 30 per call. Split it up.`);
    if (r.entities.length > 1 && (a.name !== undefined || a.add_aliases?.length || a.remove_aliases?.length)) return failWith('invalid_argument', `A name or alias applies to one entity, but "${[a.entity].flat().join(', ')}" resolved to ${r.entities.length}. Repeat with a single entity id; only "area" can be set for several at once.`, { candidates: r.entities.slice(0, 8).map((v) => ({ entity_id: v.entity_id, name: v.name, area: v.area, state: v.state, score: 0 })) });
    let areaId: string | null | undefined; let areaName = '';
    if (a.area !== undefined) {
      if (/^(none|no area|unassigned|null|)$/i.test(a.area.trim())) { areaId = null; areaName = 'no area'; }
      else { const f = home.findArea(a.area); if (!f) return failWith('area_not_found', `No area matches "${a.area}". Areas: ${[...ha.areas.values()].map((x) => x.name).join(', ')}. Repeat with one of them, or "none".`, { valid_options: [...ha.areas.values()].map((x) => x.name) }); areaId = f.area_id; areaName = f.name; }
    }
    const noReg = r.entities.filter((v) => !ha.entityReg.has(v.entity_id));
    if (noReg.length) return failWith('unsupported', `${noReg.map((v) => v.entity_id).join(', ')} ${noReg.length === 1 ? 'has' : 'have'} no registry entry (set up in YAML without a unique id), so Home Assistant cannot rename or move ${noReg.length === 1 ? 'it' : 'them'} from here. Leave ${noReg.length === 1 ? 'it' : 'them'} out.`);
    type Change = { entity_id: string; label: string; patch: Record<string, any>; before: Record<string, any>; lines: string[] };
    const changes: Change[] = [];
    for (const v of r.entities) {
      const reg = ha.entityReg.get(v.entity_id)!; const patch: Record<string, any> = {}; const before: Record<string, any> = {}; const lines: string[] = [];
      if (a.name !== undefined) { const next = a.name.trim() || null; if ((reg.name ?? null) !== next) { patch.name = next; before.name = reg.name ?? null; lines.push(`name "${v.name}" → ${next === null ? `the default ("${reg.original_name ?? v.name}")` : `"${next}"`}`); } }
      if (areaId !== undefined && (reg.area_id ?? null) !== areaId) { patch.area_id = areaId; before.area_id = reg.area_id ?? null; lines.push(`area ${v.area ?? 'none'} → ${areaName}`); }
      if (a.add_aliases?.length || a.remove_aliases?.length) {
        const cur = [...(reg.aliases ?? [])]; const drop = new Set((a.remove_aliases ?? []).map(norm));
        const next = cur.filter((x) => !drop.has(norm(x))); for (const al of a.add_aliases ?? []) if (!next.some((x) => norm(x) === norm(al))) next.push(al.trim());
        if (JSON.stringify(next) !== JSON.stringify(cur)) { patch.aliases = next; before.aliases = cur; lines.push(`aliases [${cur.join(', ')}] → [${next.join(', ')}]`); }
      }
      if (lines.length) changes.push({ entity_id: v.entity_id, label: v.name, patch, before, lines });
    }
    if (!changes.length) return out(`No change: ${r.entities.length === 1 ? `${r.entities[0]!.name} (${r.entities[0]!.entity_id}) already has` : `all ${r.entities.length} entities already have`} those values.`, { status: 'unchanged', entities: r.entities.map((v) => v.entity_id) }, { kind: 'action', title: 'No change', subtitle: 'Already set that way.' });
    const touched = r.entities.filter((v) => changes.some((c) => c.entity_id === v.entity_id));
    const verdict = verdictFor(home, { domain: 'entity_registry', service: 'update', entities: touched, data: {} });
    if (verdict.level === 'deny') { audit({ tool: 'ha_registry_update', result: 'blocked', action: 'registry.update', entities: changes.map((c) => c.entity_id), error: verdict.reason, sensitive: true }); return failWith(/read-only/.test(verdict.reason) ? 'read_only' : 'blocked', `Not changed: ${verdict.reason}. Do not retry another way.`); }
    const bound = { op: 'registry_update', changes: changes.map((c) => ({ entity_id: c.entity_id, patch: c.patch })) };
    const summary = changes.map((c) => `${c.label} (${c.entity_id}): ${c.lines.join('; ')}`);
    const rows: Row[] = changes.map((c) => ({ label: c.label, value: c.lines.join('; ').slice(0, 90), sub: c.entity_id, entity_id: c.entity_id }));
    if (!a.confirm) {
      const t = issueConfirmToken(bound);
      audit({ tool: 'ha_registry_update', result: 'preview', action: 'registry.update', entities: changes.map((c) => c.entity_id), data: { changes: bound.changes }, sensitive: true });
      return out(`NOT CHANGED. This would update Home Assistant's records for ${plural(changes.length, 'entity', 'entities')}:\n${summary.join('\n')}\nShow this to the person; after a clear yes repeat the identical call with confirm=true and confirm_token="${t.token}" (valid 5 minutes).`,
        { status: 'needs_confirmation', ok: false, requires_confirmation: true, error_code: 'needs_confirmation', changes: bound.changes, confirm_token: t.token, expires_at: t.expiresAt },
        { kind: 'confirm', title: 'Confirmation needed', subtitle: `Update ${plural(changes.length, 'entity record')}`, tone: 'warn', rows, footer: 'Nothing has changed. Approve in chat to proceed.', error_code: 'needs_confirmation' });
    }
    const chk = checkConfirmToken(a.confirm_token, bound, Date.now(), false);
    if (!chk.ok) { audit({ tool: 'ha_registry_update', result: 'blocked', action: 'registry.update', entities: changes.map((c) => c.entity_id), error: chk.error, sensitive: true }); return failWith('confirm_token_invalid', `Not changed: ${chk.error}.`, { hint: 'Call again without confirm for a fresh preview and token.' }); }
    const gate = writeGate();
    if (gate) { audit({ tool: 'ha_registry_update', result: gate.status, action: 'registry.update', entities: changes.map((c) => c.entity_id), error: gate.error, sensitive: true }); return failWith(gate.status === 'rate_limited' ? 'rate_limited' : 'read_only', `Not changed: ${gate.error}.`); }
    assertAuditWritable();
    spendConfirmToken(a.confirm_token);
    const write_id = newWriteId(); const done: Change[] = [];
    try {
      for (const c of changes) {
        const res = await ha.ws<{ entity_entry?: Record<string, any> }>({ type: 'config/entity_registry/update', entity_id: c.entity_id, ...c.patch });
        done.push(c);
        // the registry reloads itself a moment later; patch the cached entry now so the very next read is already right
        const cur = ha.entityReg.get(c.entity_id); if (cur) ha.entityReg.set(c.entity_id, { ...cur, ...c.patch, ...(res?.entity_entry ? { name: res.entity_entry.name, area_id: res.entity_entry.area_id, aliases: res.entity_entry.aliases } : {}) });
      }
    } catch (e) {
      const msg = String((e as any)?.message ?? e).slice(0, 300);
      if (done.length) ha.registryRev++;
      audit({ id: write_id, tool: 'ha_registry_update', result: 'error', action: 'registry.update', entities: changes.map((c) => c.entity_id), data: { changes: bound.changes, applied: done.map((c) => c.entity_id) }, before: Object.fromEntries(done.map((c) => [c.entity_id, c.before])), error: msg, sensitive: true, confirmed: true });
      return failWith(explainHaError(msg).code, `Home Assistant refused the update for ${changes[done.length]!.entity_id}: ${msg}. ${done.length ? `${done.length} of ${changes.length} were already updated (${done.map((c) => c.entity_id).join(', ')}).` : 'Nothing was changed.'} ${explainHaError(msg).help}`, { applied: done.map((c) => c.entity_id), write_id });
    }
    ha.registryRev++;
    audit({ id: write_id, tool: 'ha_registry_update', result: 'ok', action: 'registry.update', entities: changes.map((c) => c.entity_id), data: { changes: bound.changes }, before: Object.fromEntries(changes.map((c) => [c.entity_id, c.before])), after: Object.fromEntries(changes.map((c) => [c.entity_id, c.patch])), sensitive: true, confirmed: true });
    return out(`Updated ${plural(changes.length, 'entity', 'entities')}:\n${summary.join('\n')}\nTo put it back, call ha_registry_update again with the previous values (in "previous"). (write ${write_id})`,
      { status: 'done', write_id, changes: bound.changes, previous: Object.fromEntries(changes.map((c) => [c.entity_id, c.before])) },
      { kind: 'action', title: 'Records updated', tone: 'ok', rows, footer: write_id });
  });

  // ============================== messages ==============================
  tool('ha_notify', {
    title: 'Send a notification or speak a message',
    description: 'Deliver a message now. Pick exactly one: "to" sends a push notification to a phone, tablet or computer (a notify entity, e.g. "Kitchen Tablet"; ha_search {domain:"notify"} lists them); "speak_on" says it aloud on a speaker with text-to-speech. It makes sound or buzzes a device: use it only when the person asked for a message or an announcement, never as a side effect and never to test. It cannot schedule ("in 20 minutes"): say so, or offer a to-do with a due time (ha_todo). Speaking between 22:00 and 07:00 returns a preview that needs confirm. It does not change the speaker\'s volume or grouping. Examples: {to:"Kitchen Tablet", title:"Laundry", message:"The dryer is done."}; {speak_on:"Kitchen", message:"Dinner is ready."}.',
    input: z.object({
      message: z.string().min(1).max(600).describe('The text to deliver, as it should be read.'),
      title: z.string().max(120).optional().describe('Notification title (push only).'),
      to: z.string().max(120).optional().describe('Who gets a push: a notify entity name or id.'),
      speak_on: z.string().max(120).optional().describe('Speaker to say it on: a media player name or id.'),
      voice: z.string().max(120).optional().describe('Text-to-speech engine (a tts entity) when there are several. Default: the first one available.'),
      ...confirmShape,
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, async (a) => {
    if (!!a.to === !!a.speak_on) return failWith('invalid_argument', `Pass exactly one of "to" (push to a device) or "speak_on" (say it on a speaker). Push targets: ${listOr(home.all({ domain: 'notify' }).map((v) => v.name)) || 'none'}.`, { valid_options: home.all({ domain: 'notify' }).map((v) => v.name) });
    if (a.to) {
      const r = home.resolveTarget({ entity: a.to }, { domains: ['notify'] });
      if (!r.ok) return failTarget(r, { valid_options: home.all({ domain: 'notify' }).map((v) => v.name) });
      const wk = wrongKind(r.entities, ['notify'], 'a device that takes push notifications'); if (wk) return wk;
      if (r.entities.length > 1) return failWith('ambiguous_entity', `"${a.to}" matches ${r.entities.length} devices. Repeat with one.`, { candidates: r.entities.map((v) => ({ entity_id: v.entity_id, name: v.name, area: v.area, state: v.state, score: 0 })) });
      const res = await act('ha_notify', 'notify', 'send_message', r.entities, { message: a.message, ...(a.title ? { title: a.title } : {}) }, a, 600);
      if (res.status === 'done') res.summary = `Sent to ${r.entities[0]!.name} (${r.entities[0]!.entity_id}): "${a.message.slice(0, 80)}". Delivery to the device is not confirmed by Home Assistant. (write ${res.write_id})`;
      return actionOut([res], 'Notification sent');
    }
    const sp = home.resolveTarget({ entity: a.speak_on! }, { domains: ['media_player'] });
    if (!sp.ok) return failTarget(sp);
    const wk = wrongKind(sp.entities, ['media_player'], 'a speaker'); if (wk) return wk;
    if (sp.entities.length > 1) return failWith('ambiguous_entity', `"${a.speak_on}" matches ${sp.entities.length} speakers; announcing on several at once would group or interrupt them. Repeat with one.`, { candidates: sp.entities.slice(0, 8).map((v) => ({ entity_id: v.entity_id, name: v.name, area: v.area, state: v.state, score: 0 })) });
    const speaker = sp.entities[0]!;
    if (speaker.state === 'unavailable') return failWith('entity_unavailable', `${speaker.name} (${speaker.entity_id}) is offline, so nothing can be said on it. Pick another speaker or send a push with "to".`);
    const engines = home.all({ domain: 'tts' });
    let engine: EntityView | undefined;
    if (a.voice) { const r = home.resolveTarget({ entity: a.voice }, { domains: ['tts'] }); if (!r.ok) return failTarget(r, { valid_options: engines.map((v) => v.name) }); const k = wrongKind(r.entities, ['tts'], 'a text-to-speech engine'); if (k) return k; engine = r.entities[0]; }
    else engine = engines.find((v) => v.state !== 'unavailable');
    if (!engine) return failWith('unsupported', `No text-to-speech engine is available in Home Assistant${engines.length ? ` (${engines.map((v) => v.name).join(', ')} unavailable)` : ''}. Send a push with "to" instead.`);
    // the speaker is service data, not the call's target, so check it against the deny rules here
    const sv = verdictFor(home, { domain: 'media_player', service: 'play_media', entities: [speaker], data: { announce: true } });
    if (sv.level === 'deny') return failWith('blocked', `Not said: ${sv.reason}.`);
    const res = await act('ha_notify', 'tts', 'speak', [engine], { media_player_entity_id: speaker.entity_id, message: a.message }, a, 600);
    if (res.status === 'done') res.summary = `Speaking on ${speaker.name} (${speaker.entity_id}) with ${engine.name}: "${a.message.slice(0, 80)}". (write ${res.write_id})`;
    const o = actionOut([res], `Say on ${speaker.name}`);
    o.structuredContent.speaker = speaker.entity_id;
    return o;
  });
}
