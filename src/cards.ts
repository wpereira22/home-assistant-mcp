// Tool results: compact text for the model, structuredContent for programs, and a card spec the ui://ha/card.html view renders.
// Card fields only ever get added, never renamed: other modules build Cards and Rows too.
import { describe, isOn, stateLabel, type Candidate, type EntityView, type TargetResult } from './home.js';
import type { ActionResult } from './actions.js';


export type Tone = 'ok' | 'warn' | 'danger' | 'info';
/** A level shown as a bar: brightness, volume, position, battery, a temperature inside its range, or a plain share. */
export interface Bar { pct: number; kind?: 'brightness' | 'volume' | 'temperature' | 'position' | 'battery' | 'level'; label?: string; color?: string }
export interface Row {
  label: string; value?: string; sub?: string; on?: boolean; entity_id?: string; tone?: Tone;
  /** short state chip ("on", "offline", "open", "3 open") */ chip?: string;
  bar?: Bar;
  /** section heading this row belongs under (an area name, a day, "Open"/"Done") */ group?: string;
  /** true for a group entity (one tap would switch many devices): the view shows no toggle or slider for it */ many?: boolean;
  /** set on a to-do row so the view can offer "done": { list: entity id, item: uid or summary } */ todo?: { list: string; item: string; done: boolean };
}
export interface Spark { label: string; unit?: string; points: [string, number][]; min?: number; max?: number }
export interface Stat { label: string; value: string; sub?: string; tone?: Tone }
export interface TimelineItem { at: string; label: string; value?: string; by?: string; tone?: Tone }
export interface Card {
  kind: 'entities' | 'action' | 'overview' | 'history' | 'log' | 'diff' | 'image' | 'confirm' | 'list' | 'error' | 'timeline' | 'todo' | 'weather' | 'calendar';
  title: string; subtitle?: string; tone?: Tone;
  rows?: Row[]; chips?: string[]; spark?: Spark[]; diff?: string; footer?: string;
  /** headline numbers shown as tiles */ stats?: Stat[];
  /** events in time order, newest first; the view groups them by day */ timeline?: TimelineItem[];
  /** what to show instead of rows when there is nothing */ empty?: string;
  /** the next step, in one line */ hint?: string;
  error_code?: string;
  /** write id the view may offer to undo (through ha_undo, same safety rules) */ undo?: string;
}
export const CARD_URI = 'ui://ha/card.html';
const TEXT_MAX = 12000;
export const clip = (s: string, max = TEXT_MAX) => (s.length > max ? s.slice(0, max) + `\n… truncated (${s.length - max} more characters); narrow the query` : s);

/** Stable machine-readable failure codes (structuredContent.error_code). */
export type ErrorCode =
  | 'ambiguous_entity' | 'entity_not_found' | 'area_not_found' | 'floor_not_found' | 'invalid_target' | 'empty_target' | 'wrong_domain'
  | 'invalid_argument' | 'invalid_option' | 'out_of_range' | 'unsupported' | 'entity_unavailable' | 'not_found' | 'window_too_large'
  | 'needs_confirmation' | 'confirm_token_invalid' | 'blocked' | 'read_only' | 'rate_limited'
  | 'ha_unreachable' | 'ha_refused' | 'ha_error' | 'timeout' | 'unauthorized' | 'internal_error' | 'error';

export function entityLine(v: EntityView): string { return `${v.entity_id} | ${v.name} | ${describe(v)}${v.area ? ' | ' + v.area : ''}`; }

const clampPct = (n: number) => Math.max(0, Math.min(100, Math.round(n)));
/** Kelvin to an approximate display colour (warm amber … cool blue-white), for the brightness bar of a white light. */
function kelvinColor(k: number): string {
  const t = Math.max(0, Math.min(1, (k - 2000) / 4500));
  const mix = (a: number, b: number) => Math.round(a + (b - a) * t);
  return `rgb(${mix(255, 205)},${mix(166, 225)},${mix(70, 255)})`;
}
/** The level worth drawing for an entity, if it has one. */
export function barOf(v: Pick<EntityView, 'domain' | 'state' | 'attributes'>): Bar | undefined {
  const a = v.attributes ?? {};
  switch (v.domain) {
    case 'light': {
      if (v.state !== 'on' || typeof a.brightness !== 'number') return undefined;
      const color = Array.isArray(a.rgb_color) && a.color_mode && !['color_temp', 'brightness', 'onoff'].includes(a.color_mode) ? `rgb(${a.rgb_color.slice(0, 3).join(',')})` : a.color_temp_kelvin ? kelvinColor(Number(a.color_temp_kelvin)) : undefined;
      return { pct: clampPct((a.brightness / 255) * 100), kind: 'brightness', color };
    }
    case 'media_player': return typeof a.volume_level === 'number' ? { pct: clampPct(a.volume_level * 100), kind: 'volume', label: a.is_volume_muted ? 'muted' : undefined } : undefined;
    case 'cover': return typeof a.current_position === 'number' ? { pct: clampPct(a.current_position), kind: 'position' } : undefined;
    case 'fan': return v.state === 'on' && typeof a.percentage === 'number' ? { pct: clampPct(a.percentage), kind: 'level' } : undefined;
    case 'climate': case 'water_heater': {
      const cur = Number(a.current_temperature), lo = Number(a.min_temp ?? 45), hi = Number(a.max_temp ?? 95);
      if (!Number.isFinite(cur) || !(hi > lo)) return undefined;
      return { pct: clampPct(((cur - lo) / (hi - lo)) * 100), kind: 'temperature', label: a.temperature != null ? `${cur}° → ${a.temperature}°` : `${cur}°` };
    }
    case 'humidifier': return typeof a.current_humidity === 'number' ? { pct: clampPct(a.current_humidity), kind: 'level', label: `${a.current_humidity}%` } : undefined;
    case 'vacuum': return typeof a.battery_level === 'number' ? { pct: clampPct(a.battery_level), kind: 'battery' } : undefined;
    case 'sensor': {
      const n = Number(v.state);
      if (!Number.isFinite(n) || v.state === '') return undefined;
      if (a.device_class === 'battery' && a.unit_of_measurement === '%') return { pct: clampPct(n), kind: 'battery' };
      if ((a.device_class === 'humidity' || a.device_class === 'moisture') && a.unit_of_measurement === '%') return { pct: clampPct(n), kind: 'level' };
      return undefined;
    }
    case 'number': case 'input_number': {
      const n = Number(v.state), lo = Number(a.min), hi = Number(a.max);
      return Number.isFinite(n) && hi > lo ? { pct: clampPct(((n - lo) / (hi - lo)) * 100), kind: 'level' } : undefined;
    }
    default: return undefined;
  }
}
export function entityRow(v: EntityView): Row {
  const dead = v.state === 'unavailable';
  const row: Row = { label: v.name, value: describe(v), sub: [v.area, v.entity_id].filter(Boolean).join(' · '), on: isOn(v), entity_id: v.entity_id, tone: dead ? 'warn' : undefined, chip: stateLabel(v) };
  const bar = barOf(v); if (bar) row.bar = bar;
  // a room/zone group or a group helper switches many devices at once: the card shows it but offers no one-tap control
  const a = v.attributes ?? {};
  if (Array.isArray(a.entity_id) || a.is_hue_group || ['room', 'zone', 'grouped_light'].includes(a.hue_type)) row.many = true;
  return row;
}
const DOMAIN_ORDER = ['light', 'switch', 'fan', 'media_player', 'climate', 'cover', 'lock', 'alarm_control_panel', 'vacuum', 'humidifier', 'input_boolean', 'scene', 'script', 'binary_sensor', 'sensor', 'camera'];
const domRank = (d: string) => { const i = DOMAIN_ORDER.indexOf(d); return i < 0 ? 99 : i; };
/** Rows grouped under their area (areas A–Z, "No area" last), devices before sensors inside each. */
export function groupedRows(views: EntityView[], max = 60): Row[] {
  const sorted = [...views].sort((a, b) => (a.area ? 0 : 1) - (b.area ? 0 : 1) || String(a.area).localeCompare(String(b.area)) || domRank(a.domain) - domRank(b.domain) || a.name.localeCompare(b.name));
  return sorted.slice(0, max).map((v) => ({ ...entityRow(v), sub: v.entity_id, group: v.area ?? 'No area' }));
}
export function entityData(v: EntityView, withAttributes = false): Record<string, unknown> {
  const o: Record<string, unknown> = { entity_id: v.entity_id, name: v.name, state: v.state, summary: describe(v), area: v.area, last_changed: v.last_changed };
  if (v.floor) o.floor = v.floor;
  if (v.device) o.device = v.device;
  if (withAttributes) o.attributes = trimAttrs(v.attributes);
  return o;
}
const DROP_ATTRS = new Set(['entity_picture', 'access_token', 'entity_picture_local', 'media_image_url', 'icon', 'supported_features', 'friendly_name']);
export function trimAttrs(a: Record<string, any>): Record<string, unknown> {
  const o: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(a ?? {})) {
    if (DROP_ATTRS.has(k)) continue;
    if (typeof v === 'string') o[k] = v.length > 300 ? v.slice(0, 300) + '…' : v;
    else if (Array.isArray(v)) o[k] = v.length > 40 ? [...v.slice(0, 40), `… ${v.length - 40} more`] : v;
    else if (v && typeof v === 'object') { const s = JSON.stringify(v); o[k] = s.length > 600 ? s.slice(0, 600) + '…' : v; }
    else o[k] = v;
  }
  return o;
}

export interface ToolOut { content: any[]; structuredContent: Record<string, unknown>; isError?: boolean }
export function out(text: string, data: Record<string, unknown>, card?: Card, opts: { isError?: boolean; extra?: any[] } = {}): ToolOut {
  const t = clip(text);
  return {
    content: [{ type: 'text', text: t }, ...(opts.extra ?? [])],
    structuredContent: { ok: !opts.isError, summary: t.split('\n')[0]!.slice(0, 300), ...data, ...(card ? { card } : {}) },
    ...(opts.isError ? { isError: true } : {}),
  };
}
const candRows = (c: Candidate[] | undefined): Row[] => (c ?? []).slice(0, 8).map((x) => ({ label: x.name, value: x.state, sub: [x.area, x.entity_id].filter(Boolean).join(' · '), entity_id: x.entity_id, chip: x.state === 'unavailable' ? 'offline' : x.state }));
const TITLES: Partial<Record<ErrorCode, string>> = {
  ambiguous_entity: 'Which one?', entity_not_found: 'Nothing by that name', area_not_found: 'No such area', floor_not_found: 'No such floor', invalid_option: 'Not one of the options', out_of_range: 'Out of range',
  entity_unavailable: 'Device offline', rate_limited: 'Too many requests', ha_unreachable: 'Home Assistant unreachable', read_only: 'Read-only mode', unsupported: 'Not supported by this device', confirm_token_invalid: 'Confirmation did not match',
};
/**
 * A failed tool call. `message` says what happened, why, and the next call to make. `data.error_code` is the stable code
 * (default "error"); `data.candidates` and `data.valid_options` carry the choices; `data.hint` is the next step alone.
 */
export function fail(message: string, data: Record<string, unknown> = {}): ToolOut {
  const code = String(data.error_code ?? 'error') as ErrorCode;
  const cands = Array.isArray(data.candidates) ? (data.candidates as Candidate[]) : undefined;
  const opts = Array.isArray(data.valid_options) ? (data.valid_options as unknown[]).map(String) : undefined;
  const card: Card = { kind: 'error', title: TITLES[code] ?? 'Not done', subtitle: message.slice(0, 240), tone: code === 'ambiguous_entity' ? 'warn' : 'danger', error_code: code };
  if (cands?.length) card.rows = candRows(cands);
  if (opts?.length) card.chips = opts.slice(0, 24);
  if (typeof data.hint === 'string' && data.hint) card.hint = data.hint;
  else if (cands?.length) card.hint = 'Repeat the call with one of these entity ids.';
  const clean: Record<string, unknown> = { ...data }; if (clean.candidates === undefined) delete clean.candidates; if (clean.hint === undefined) delete clean.hint;
  return out(message, { ...clean, ok: false, error: message, error_code: code }, card, { isError: true });
}
export const failWith = (code: ErrorCode, message: string, data: Record<string, unknown> = {}): ToolOut => fail(message, { ...data, error_code: code });
/** The failure for a name or area that did not resolve, with its candidates and code. */
export function failTarget(r: Extract<TargetResult, { ok: false }>, data: Record<string, unknown> = {}): ToolOut {
  return fail(r.error, { ...data, error_code: r.code ?? (r.candidates?.length ? 'ambiguous_entity' : 'entity_not_found'), candidates: r.candidates, hint: r.hint });
}

/** Home Assistant's own error text, turned into a code and one plain sentence about what to do. */
export function explainHaError(raw: string): { code: ErrorCode; help: string } {
  const m = String(raw ?? '');
  if (/not reachable|websocket down|connection lost/i.test(m)) return { code: 'ha_unreachable', help: 'This server lost its link to Home Assistant; it reconnects by itself. Try again in a moment, or call ha_health.' };
  if (/timed? ?out|timeout/i.test(m)) return { code: 'timeout', help: 'The device did not answer in time and may be offline. ha_get_state shows whether it is unavailable.' };
  if (/does not support|not support|unsupported|not_supported/i.test(m)) return { code: 'unsupported', help: 'This device cannot do that. ha_get_state with attributes=true shows what it supports.' };
  if (/unauthori[sz]ed|forbidden|(?<!extra keys )not allowed/i.test(m)) return { code: 'unauthorized', help: 'Home Assistant refused this for the server\'s account. Nothing to retry; tell the person.' };
  if (/extra keys not allowed|required key not provided|expected |invalid|not a valid|out of range|must be|not in/i.test(m)) return { code: 'invalid_argument', help: 'A value was missing, misnamed or out of range. ha_list_services with this domain and service lists the fields it takes.' };
  if (/not[_ ]found|unknown (service|entity)|unable to find/i.test(m)) return { code: 'not_found', help: 'Home Assistant does not know that service or entity. Check with ha_list_services or ha_search.' };
  return { code: 'ha_refused', help: 'Home Assistant rejected the call. ha_error_log may show why.' };
}

/** One result for one or more ActionResults (a call can fan out per domain). */
export function actionOut(results: ActionResult[], title: string): ToolOut {
  const worst = results.find((r) => r.status === 'error' || r.status === 'blocked' || r.status === 'rate_limited');
  const pending = results.filter((r) => r.status === 'needs_confirmation');
  const status = worst ? worst.status : pending.length ? 'needs_confirmation' : results.every((r) => r.status === 'preview') ? 'preview' : 'done';
  let text = results.map((r) => r.summary).join('\n');
  const rows: Row[] = results.flatMap((r) => r.changes.map((c) => {
    const after = c.after.split(' ')[0]!;
    return { label: c.name, value: r.status === 'done' && c.changed ? `${c.before} → ${c.after}` : c.after, sub: c.entity_id, entity_id: c.entity_id, on: ['on', 'playing', 'open'].includes(after), chip: after === 'unavailable' ? 'offline' : after, tone: r.status === 'done' ? (r.verified === false && !c.changed ? 'warn' as const : undefined) : r.status === 'needs_confirmation' ? 'warn' as const : r.status === 'preview' ? 'info' as const : 'danger' as const };
  }));
  const unverified = results.some((r) => r.verified === false);
  let error_code: ErrorCode | undefined;
  let hint: string | undefined;
  if (worst) {
    const why = String(worst.error ?? worst.reasons?.join('; ') ?? worst.summary);
    if (worst.status === 'rate_limited') { error_code = 'rate_limited'; hint = 'Wait about a minute, then repeat the call once.'; }
    else if (worst.status === 'blocked') {
      error_code = /confirm_token/.test(why) ? 'confirm_token_invalid' : /read-only/.test(why) ? 'read_only' : 'blocked';
      hint = error_code === 'confirm_token_invalid' ? 'Call again without confirm to get a fresh preview and token, show it to the person, then confirm with that token.' : error_code === 'read_only' ? 'This server is in read-only mode; nothing can be changed through it.' : 'This action is not available through this server; do not retry it another way.';
    } else { const e = explainHaError(why); error_code = e.code; hint = e.help; text += `\nWhy/next: ${e.help}`; }
  } else if (status === 'needs_confirmation') { error_code = 'needs_confirmation'; hint = 'Tell the person exactly what will happen; after a clear yes, repeat the identical call with confirm=true and the confirm_token.'; }
  const writeIds = results.map((r) => r.write_id).filter(Boolean) as string[];
  const card: Card = status === 'needs_confirmation'
    ? { kind: 'confirm', title: 'Confirmation needed', subtitle: [...new Set(pending.flatMap((p) => p.reasons ?? []))].join('; '), tone: 'warn', rows, chips: [...new Set(pending.map((p) => p.action))], footer: results.some((r) => r.status === 'done') ? 'The other parts already ran. Approve this one in chat to proceed.' : 'Nothing has changed. Approve in chat to proceed.', hint, error_code }
    : { kind: 'action', title: status === 'done' ? (unverified ? 'Sent, not confirmed' : title) : status === 'preview' ? `Preview: ${title}` : 'Not done', tone: status === 'done' ? (unverified ? 'warn' : 'ok') : status === 'preview' ? 'info' : 'danger', rows, chips: results.map((r) => r.action), footer: writeIds.join(' '),
        ...(status === 'done' && writeIds.length === 1 && rows.length ? { undo: writeIds[0] } : {}), ...(hint ? { hint } : {}), ...(error_code ? { error_code } : {}),
        ...(status !== 'done' && status !== 'preview' && worst ? { subtitle: worst.summary.slice(0, 240) } : {}), ...(unverified ? { hint: 'Check with ha_get_state before saying it worked.' } : {}) };
  const data: Record<string, unknown> = {
    status, ok: status === 'done' || status === 'preview', ...(status === 'done' ? { verified: !unverified } : {}), ...(error_code ? { error_code } : {}), ...(hint ? { hint } : {}),
    actions: results.map((r) => ({ action: r.action, status: r.status, verified: r.verified, write_id: r.write_id, changes: r.changes, reasons: r.reasons, confirm_token: r.confirm_token, expires_at: r.expires_at, response: r.response, error: r.error })),
  };
  if (worst) data.error = worst.summary;
  if (pending.length && pending.every((p) => p.confirm_token === pending[0]!.confirm_token)) { data.confirm_token = pending[0]!.confirm_token; data.expires_at = pending[0]!.expires_at; data.requires_confirmation = true; }
  const o = out(text, data, card, { isError: !!worst });
  o.structuredContent.ok = data.ok;
  return o;
}
