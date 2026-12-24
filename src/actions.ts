// The single write path: plan -> safety verdict -> (preview | confirm check) -> rate limit -> call -> settle -> audit.
import { LIMITS, READ_ONLY } from './config.js';
import { Limiter } from './ratelimit.js';
import { currentCtx } from './context.js';
import { audit, assertAuditWritable, clean, newWriteId } from './audit.js';
import { classify, checkConfirmToken, issueConfirmToken, spendConfirmToken, type Verdict } from './safety.js';
import { describe, domainOf, type EntityView, type Home } from './home.js';
import type { HaState } from './ha/types.js';

const writeClient = new Limiter(LIMITS.writeClient);
const writeGlobal = new Limiter(LIMITS.writeGlobal);
const sensitiveGlobal = new Limiter(LIMITS.sensitive);

export interface ActionRequest {
  tool: string; domain: string; service: string; entities: EntityView[]; data?: Record<string, any>;
  confirm?: boolean; confirm_token?: string; dry_run?: boolean; returnResponse?: boolean; settleMs?: number; note?: string;
}
export interface Change { entity_id: string; name: string; before: string; after: string; changed: boolean }
export interface ActionResult {
  status: 'done' | 'preview' | 'needs_confirmation' | 'blocked' | 'error' | 'rate_limited';
  action: string; summary: string; changes: Change[]; write_id?: string; reasons?: string[];
  confirm_token?: string; expires_at?: string; response?: unknown; error?: string;
  /** false when Home Assistant accepted the call but an entity that should have changed still reports its old state */
  verified?: boolean;
}

const KEEP: Record<string, string[]> = {
  light: ['brightness', 'color_mode', 'color_temp_kelvin', 'hs_color', 'xy_color', 'rgb_color', 'rgbw_color', 'rgbww_color', 'effect'],
  climate: ['temperature', 'target_temp_low', 'target_temp_high', 'preset_mode', 'fan_mode', 'hvac_action'],
  media_player: ['volume_level', 'is_volume_muted', 'source', 'media_title', 'group_members'],
  cover: ['current_position', 'current_tilt_position'],
  fan: ['percentage', 'preset_mode'],
  humidifier: ['humidity', 'mode'],
};
/** The part of a state worth keeping for audit and restore. */
export function snapshotOf(s: HaState | null | undefined): Record<string, any> | null {
  if (!s) return null;
  const out: Record<string, any> = { state: s.state };
  for (const k of KEEP[domainOf(s.entity_id)] ?? []) if (s.attributes?.[k] !== undefined && s.attributes[k] !== null) out[k] = s.attributes[k];
  return out;
}
const peersOf = (home: Home) => (deviceId: string) => { const d: string[] = []; for (const r of home.ha.entityReg.values()) if (r.device_id === deviceId) d.push(domainOf(r.entity_id)); return d; };
export const verdictFor = (home: Home, req: Pick<ActionRequest, 'domain' | 'service' | 'entities' | 'data'>): Verdict => classify({ domain: req.domain, service: req.service, entities: req.entities, data: req.data ?? {} }, peersOf(home), (id) => home.view(id) ?? undefined);

const NO_STATE_FLIP = new Set(['script', 'scene', 'button', 'input_button']);
/** Does this service promise a visible state change for an entity in this state? */
export function expectsChange(service: string, state: string, domain?: string): boolean {
  if (state === 'unavailable' || state === 'unknown') return false;
  // running a script or scene, or pressing a button, is an event: its own state is not expected to flip
  if (domain && NO_STATE_FLIP.has(domain)) return false;
  if (service === 'toggle') return true;
  if (service === 'turn_on') return state === 'off';
  if (service === 'turn_off') return state === 'on';
  if (service === 'lock') return state === 'unlocked';
  if (service === 'unlock') return state === 'locked';
  if (service === 'open_cover') return state === 'closed';
  if (service === 'close_cover') return state === 'open';
  return false;
}
function waitForSettle(home: Home, ids: string[], maxMs: number): Promise<void> {
  if (!ids.length || maxMs <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const pending = new Set(ids); let quiet: NodeJS.Timeout | null = null;
    const done = () => { off(); clearTimeout(hard); if (quiet) clearTimeout(quiet); resolve(); };
    const off = home.ha.onState((id) => {
      if (!pending.has(id) && !ids.includes(id)) return;
      pending.delete(id);
      if (quiet) clearTimeout(quiet);
      quiet = setTimeout(done, pending.size ? 450 : 150);
    });
    const hard = setTimeout(done, maxMs);
  });
}

/** Services whose effect depends on the state they start from: a yes to "toggle" is a yes to the direction the person was shown. */
const FLIPS = /^toggle|^media_play_pause$/;
/** What a confirmation is bound to: the exact call, why it needed a yes and, for a toggle, the state it was shown in. */
function boundTo(home: Home, req: ActionRequest, verdict: Verdict): Record<string, unknown> {
  const entities = req.entities.map((e) => e.entity_id).sort();
  return {
    domain: req.domain, service: req.service, entities, data: req.data ?? {}, reasons: verdict.level === 'confirm' ? [...verdict.reasons].sort() : [],
    ...(FLIPS.test(req.service) ? { from: entities.map((id) => home.ha.states.get(id)?.state ?? null) } : {}),
  };
}
const withData = (data: Record<string, any>) => { if (!Object.keys(data).length) return ''; const s = JSON.stringify(clean(data)); return ` with ${s.length > 700 ? s.slice(0, 700) + '…' : s}`; };
/** Handed only from executeBatch to executeAction, never built from tool input: the batch already passed the limits, and maybe got its yes. */
interface Passed { limits: true; confirmed: boolean }

export async function executeAction(home: Home, req: ActionRequest): Promise<ActionResult> { return run(home, req); }

async function run(home: Home, req: ActionRequest, passed?: Passed): Promise<ActionResult> {
  const data = req.data ?? {};
  const action = `${req.domain}.${req.service}`;
  const ids = req.entities.map((e) => e.entity_id).sort();
  const before: Record<string, any> = {}; for (const e of req.entities) before[e.entity_id] = snapshotOf(home.ha.states.get(e.entity_id));
  const pre = (): Change[] => req.entities.map((e) => ({ entity_id: e.entity_id, name: e.name, before: describe(e), after: describe(e), changed: false }));
  const base = { tool: req.tool, action, entities: ids, data, note: req.note };

  const verdict = verdictFor(home, req);
  if (verdict.level === 'deny') {
    const write_id = audit({ ...base, result: 'blocked', error: verdict.reason });
    return { status: 'blocked', action, summary: `Blocked: ${verdict.reason}.`, changes: pre(), reasons: [verdict.reason], write_id };
  }
  const sensitive = verdict.level === 'confirm';
  const bound = boundTo(home, req, verdict);
  if (req.dry_run || (sensitive && !req.confirm && !passed?.confirmed)) {
    const t = issueConfirmToken(bound);
    const write_id = audit({ ...base, result: 'preview', sensitive, before });
    const who = req.entities.length ? req.entities.map((e) => `${e.name} (${e.entity_id}, now ${describe(e)})`).slice(0, 12).join('; ') + (req.entities.length > 12 ? `; +${req.entities.length - 12} more` : '') : 'no specific entity';
    return sensitive
      ? { status: 'needs_confirmation', action, changes: pre(), reasons: verdict.reasons, confirm_token: t.token, expires_at: t.expiresAt, write_id,
          summary: `NOT DONE. ${action} on ${who}${withData(data)} needs confirmation because ${verdict.reasons.join('; ')}. Tell the person exactly what will happen and get a clear yes; then repeat this same call with confirm=true and confirm_token="${t.token}" (valid 5 minutes).` }
      : { status: 'preview', action, changes: pre(), confirm_token: t.token, expires_at: t.expiresAt, write_id, summary: `Preview only (dry_run): would call ${action} on ${who}${withData(data)}. Nothing changed.` };
  }
  const byToken = sensitive && !passed?.confirmed;
  if (byToken) {
    const chk = checkConfirmToken(req.confirm_token, bound, Date.now(), false);
    if (!chk.ok) { audit({ ...base, result: 'blocked', sensitive, error: chk.error }); return { status: 'blocked', action, summary: `Not done: ${chk.error}.`, changes: pre(), error: chk.error }; }
  }
  if (!passed?.limits && overLimit(sensitive)) {
    audit({ ...base, result: 'rate_limited', sensitive });
    return { status: 'rate_limited', action, summary: 'Rate limited: too many writes; wait a minute and try again.', changes: pre() };
  }
  assertAuditWritable();
  if (byToken) spendConfirmToken(req.confirm_token);
  const write_id = newWriteId();
  const t0 = Date.now();
  try {
    const settle = waitForSettle(home, ids, req.settleMs ?? 1600);
    const resp = await home.ha.callService(req.domain, req.service, data, ids.length ? { entity_id: ids } : undefined, !!req.returnResponse);
    await settle;
    // a device that should have changed but has not reported yet gets a little longer before we call it unconfirmed
    const stuck = () => req.entities.filter((e) => expectsChange(req.service, e.state, e.domain) && JSON.stringify(before[e.entity_id]) === JSON.stringify(snapshotOf(home.ha.states.get(e.entity_id))));
    if (req.settleMs === undefined && stuck().length) await waitForSettle(home, stuck().map((e) => e.entity_id), 2500);
    const unconfirmed = stuck();
    const after: Record<string, any> = {}; const changes: Change[] = [];
    for (const e of req.entities) {
      const now = home.view(e.entity_id);
      after[e.entity_id] = snapshotOf(home.ha.states.get(e.entity_id));
      const b = describe(e), a = now ? describe(now) : 'gone';
      changes.push({ entity_id: e.entity_id, name: e.name, before: b, after: a, changed: JSON.stringify(before[e.entity_id]) !== JSON.stringify(after[e.entity_id]) });
    }
    audit({ ...base, id: write_id, result: 'ok', sensitive, confirmed: sensitive || undefined, before, after, ms: Date.now() - t0, note: unconfirmed.length ? `no state change observed for ${unconfirmed.map((e) => e.entity_id).join(', ')}` : base.note });
    const moved = changes.filter((c) => c.changed);
    const head = changes.length === 0 ? `${action} called.`
      : changes.length <= 6 ? changes.map((c) => `${c.name}: ${c.changed ? `${c.before} → ${c.after}` : `${c.after} (no change seen yet)`}`).join('; ') + '.'
      : `${action}: ${moved.length} of ${changes.length} entities changed.`;
    if (unconfirmed.length) return { status: 'done', verified: false, action, changes, write_id,
      summary: `Sent, but NOT confirmed: Home Assistant accepted ${action}, yet ${unconfirmed.slice(0, 5).map((e) => `${e.name} still reports ${describe(home.view(e.entity_id) ?? e)}`).join('; ')} after ${Math.round((Date.now() - t0) / 1000)} s. The device may be offline or slow; check with ha_get_state before saying it worked.${moved.length ? ` Changed: ${moved.map((c) => `${c.name} ${c.before} → ${c.after}`).slice(0, 5).join('; ')}.` : ''} (write ${write_id})` };
    return { status: 'done', verified: true, action, summary: `Done. ${head} (write ${write_id}; undo with ha_undo)`, changes, write_id, response: req.returnResponse ? (resp as any)?.response ?? resp : undefined };
  } catch (e) {
    const msg = (e as any)?.message || (e as any)?.code || String(e);
    audit({ ...base, id: write_id, result: 'error', sensitive, before, error: String(msg), ms: Date.now() - t0 });
    return { status: 'error', action, summary: `Home Assistant refused ${action}: ${String(msg).slice(0, 300)}`, changes: pre(), error: String(msg), write_id };
  }
}

const overLimit = (sensitive: boolean) => writeClient.limited(currentCtx().client) || writeGlobal.limited('g') || (sensitive && sensitiveGlobal.limited('g'));

/**
 * Several calls that make up one request (an undo, a mixed ha_control). They stand or fall together: when any part is
 * sensitive, or all parts add up past the bulk limit, nothing runs until one yes covers the whole list, and a denied part
 * stops the rest. A batch counts as one write against the limits, so an undo is not cut off half way.
 */
export async function executeBatch(home: Home, reqs: ActionRequest[], c: { confirm?: boolean; confirm_token?: string; dry_run?: boolean }): Promise<ActionResult[]> {
  if (reqs.length === 1) return [await run(home, { ...reqs[0]!, ...c })];
  if (c.dry_run) { const out: ActionResult[] = []; for (const r of reqs) out.push(await run(home, { ...r, dry_run: true })); return out; }
  const verdicts = reqs.map((r) => verdictFor(home, r));
  const line = (r: ActionRequest) => `${r.domain}.${r.service} on ${r.entities.slice(0, 8).map((e) => `${e.name} (${e.entity_id}, now ${describe(e)})`).join('; ')}${r.entities.length > 8 ? `; +${r.entities.length - 8} more` : ''}${withData(r.data ?? {})}`;
  const same = (r: ActionRequest) => r.entities.map((e) => ({ entity_id: e.entity_id, name: e.name, before: describe(e), after: describe(e), changed: false }));
  const all = (status: ActionResult['status'], why: string, extra: (i: number) => Partial<ActionResult> = () => ({})): ActionResult[] => reqs.map((r, i) => ({ status, action: `${r.domain}.${r.service}`, summary: why, changes: same(r), ...extra(i) }));
  const log = (result: 'preview' | 'blocked' | 'rate_limited', error?: string) => { for (const r of reqs) audit({ tool: r.tool, action: `${r.domain}.${r.service}`, entities: r.entities.map((e) => e.entity_id).sort(), data: r.data ?? {}, note: r.note, result, sensitive: true, error }); };

  const denied = verdicts.find((v) => v.level === 'deny');
  if (denied?.level === 'deny') { log('blocked', denied.reason); return all('blocked', `Blocked: ${denied.reason}. Nothing in this call was run.`, () => ({ error: denied.reason, reasons: [denied.reason] })).slice(0, 1); }
  const reasons = verdicts.flatMap((v) => (v.level === 'confirm' ? v.reasons : []));
  const touched = new Set(reqs.flatMap((r) => r.entities.map((e) => e.entity_id))).size;
  if (touched > LIMITS.bulkConfirm) reasons.push(`this touches ${touched} entities in ${reqs.length} steps (more than ${LIMITS.bulkConfirm})`);
  const why = [...new Set(reasons)];
  if (why.length) {
    const bound = { op: 'batch', parts: reqs.map((r, i) => boundTo(home, r, verdicts[i]!)), reasons: [...why].sort() };
    if (!c.confirm) {
      const t = issueConfirmToken(bound); log('preview');
      const head = `NOT DONE. These ${reqs.length} steps go together and need one confirmation because ${why.join('; ')}. Tell the person exactly what will happen and get a clear yes; then repeat this same call with confirm=true and confirm_token="${t.token}" (valid 5 minutes).`;
      return all('needs_confirmation', '', (i) => ({ summary: `${i ? '' : head + '\n'}${i + 1}. ${line(reqs[i]!)}`, reasons: why, confirm_token: t.token, expires_at: t.expiresAt }));
    }
    const chk = checkConfirmToken(c.confirm_token, bound, Date.now(), false);
    if (!chk.ok) { log('blocked', chk.error); return all('blocked', `Not done: ${chk.error}.`, () => ({ error: chk.error })).slice(0, 1); }
  }
  if (overLimit(why.length > 0)) { log('rate_limited'); return all('rate_limited', 'Rate limited: too many writes; wait a minute and try again.').slice(0, 1); }
  assertAuditWritable();
  if (why.length) spendConfirmToken(c.confirm_token);
  const out: ActionResult[] = [];
  for (const r of reqs) out.push(await run(home, r, { limits: true, confirmed: why.length > 0 }));
  return out;
}

/**
 * The same gate executeAction applies, for confirmed writes that are not service calls (automation config, entity registry):
 * read-only mode, then the per-client, global and sensitive rate limits. Returns why the write may not run, or null.
 */
export function writeGate(sensitive = true): { status: 'blocked' | 'rate_limited'; error: string } | null {
  if (READ_ONLY) return { status: 'blocked', error: 'this server is in read-only mode (HA_MCP_READONLY=1)' };
  if (overLimit(sensitive)) return { status: 'rate_limited', error: 'too many writes; wait a minute and try again' };
  return null;
}

/** The service calls that put one entity back to a recorded snapshot. With `now`, only the settings that differ are sent. */
export function restorePlan(entityId: string, prior: Record<string, any> | null, now?: Record<string, any> | null): { domain: string; service: string; data: Record<string, any> }[] {
  if (!prior || prior.state === 'unavailable' || prior.state === 'unknown') return [];
  const d = domainOf(entityId); const on = prior.state === 'on';
  const differs = (...keys: string[]) => !now || keys.some((k) => now[k] !== prior[k]);
  switch (d) {
    case 'light': {
      if (!on) return [{ domain: 'light', service: 'turn_off', data: {} }];
      const data: Record<string, any> = {};
      if (typeof prior.brightness === 'number') data.brightness = prior.brightness;
      const m = prior.color_mode;
      if (m === 'color_temp' && prior.color_temp_kelvin) data.color_temp_kelvin = prior.color_temp_kelvin;
      else if (m === 'xy' && prior.xy_color) data.xy_color = prior.xy_color;
      else if (m === 'hs' && prior.hs_color) data.hs_color = prior.hs_color;
      else if (m === 'rgbw' && prior.rgbw_color) data.rgbw_color = prior.rgbw_color;
      else if (m === 'rgbww' && prior.rgbww_color) data.rgbww_color = prior.rgbww_color;
      else if (m === 'rgb' && prior.rgb_color) data.rgb_color = prior.rgb_color;
      return [{ domain: 'light', service: 'turn_on', data }];
    }
    case 'switch': case 'input_boolean': case 'automation': case 'siren': case 'remote': case 'humidifier':
      return [{ domain: d, service: on ? 'turn_on' : 'turn_off', data: {} }];
    case 'fan': return on ? [{ domain: 'fan', service: 'turn_on', data: prior.percentage != null ? { percentage: prior.percentage } : {} }] : [{ domain: 'fan', service: 'turn_off', data: {} }];
    case 'cover': return typeof prior.current_position === 'number' ? [{ domain: 'cover', service: 'set_cover_position', data: { position: prior.current_position } }] : [{ domain: 'cover', service: ['closed', 'closing'].includes(prior.state) ? 'close_cover' : 'open_cover', data: {} }];
    case 'climate': {
      const calls: { domain: string; service: string; data: Record<string, any> }[] = differs('state') ? [{ domain: 'climate', service: 'set_hvac_mode', data: { hvac_mode: prior.state } }] : [];
      if (!differs('state', 'temperature', 'target_temp_low', 'target_temp_high')) { /* the target is already right */ }
      else if (prior.temperature != null) calls.push({ domain: 'climate', service: 'set_temperature', data: { temperature: prior.temperature } });
      else if (prior.target_temp_low != null && prior.target_temp_high != null) calls.push({ domain: 'climate', service: 'set_temperature', data: { target_temp_low: prior.target_temp_low, target_temp_high: prior.target_temp_high } });
      if (prior.preset_mode && differs('preset_mode')) calls.push({ domain: 'climate', service: 'set_preset_mode', data: { preset_mode: prior.preset_mode } });
      return calls;
    }
    case 'media_player': {
      const calls: { domain: string; service: string; data: Record<string, any> }[] = [];
      if (typeof prior.volume_level === 'number' && differs('volume_level')) calls.push({ domain: 'media_player', service: 'volume_set', data: { volume_level: prior.volume_level } });
      if (typeof prior.is_volume_muted === 'boolean' && differs('is_volume_muted')) calls.push({ domain: 'media_player', service: 'volume_mute', data: { is_volume_muted: prior.is_volume_muted } });
      return calls;
    }
    case 'input_number': case 'number': return [{ domain: d, service: 'set_value', data: { value: Number(prior.state) } }];
    case 'input_select': case 'select': return [{ domain: d, service: 'select_option', data: { option: prior.state } }];
    case 'input_text': case 'text': return [{ domain: d, service: 'set_value', data: { value: prior.state } }];
    // caught mid-turn, the state says where it was going; jammed says nothing, and an unlock must never be a guess
    case 'lock': return ['locked', 'locking'].includes(prior.state) ? [{ domain: 'lock', service: 'lock', data: {} }] : ['unlocked', 'unlocking', 'open', 'opening'].includes(prior.state) ? [{ domain: 'lock', service: 'unlock', data: {} }] : [];
    default: return [];
  }
}

/** Settings that undo puts back, with how far apart two readings may be and still count as the same. */
const RESTORED: Record<string, [string, number][]> = {
  climate: [['temperature', 0.1], ['target_temp_low', 0.1], ['target_temp_high', 0.1], ['preset_mode', 0]],
  media_player: [['volume_level', 0.011], ['is_volume_muted', 0]],
  cover: [['current_position', 2]], fan: [['percentage', 2]],
};
const COLOUR: Record<string, [string, number]> = { color_temp: ['color_temp_kelvin', 60], xy: ['xy_color', 0.02], hs: ['hs_color', 2], rgb: ['rgb_color', 4], rgbw: ['rgbw_color', 4], rgbww: ['rgbww_color', 4] };
const near = (a: unknown, b: unknown, tol: number): boolean => (Array.isArray(b) ? Array.isArray(a) && a.length === b.length && b.every((x, i) => near(a[i], x, tol)) : typeof b === 'number' ? typeof a === 'number' && Math.abs(a - b) <= tol : a === b);
/** True when everything undo could put back already matches the snapshot. Playback is not one of those things, so a player is judged by its volume alone. */
export function matchesSnapshot(now: Record<string, any> | null, prior: Record<string, any> | null, domain = 'light'): boolean {
  if (!now || !prior) return now === prior;
  if (domain !== 'media_player' && now.state !== prior.state) return false;
  if ((RESTORED[domain] ?? []).some(([k, tol]) => prior[k] !== undefined && !near(now[k], prior[k], tol))) return false;
  if (domain !== 'light' || prior.state !== 'on') return true;
  if (typeof prior.brightness === 'number' && !near(now.brightness, prior.brightness, 3)) return false;
  if (prior.color_mode && now.color_mode !== prior.color_mode) return false;
  const c = COLOUR[prior.color_mode]; return !c || prior[c[0]] === undefined || near(now[c[0]], prior[c[0]], c[1]);
}
