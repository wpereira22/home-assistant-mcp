// What may run freely, what needs a preview + confirm=true, and what is refused outright.
// Confirmation is bound to the exact action: the preview returns a short-lived HMAC token that must come back with confirm=true.
import { createHmac, randomBytes } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { EXTRA_CONFIRM_DOMAINS, LIMITS, POLICY_FILE, QUIET_HOURS, READ_ONLY, TIME_ZONE } from './config.js';
import { safeEqual } from './secrets.js';
import type { EntityView } from './home.js';

export type Verdict = { level: 'allow' } | { level: 'confirm'; reasons: string[] } | { level: 'deny'; reason: string };
export interface PlannedAction { domain: string; service: string; entities: EntityView[]; data: Record<string, any> }

/** Services that are never exposed through this server (arbitrary code, host control, data loss). */
const DENY_DOMAINS = new Set(['shell_command', 'python_script', 'pyscript', 'hassio', 'rest_command', 'command_line', 'recorder', 'backup', 'system_log', 'logger', 'ffmpeg', 'profiler', 'cloud', 'mqtt', 'downloader']);
/** The only Supervisor (hassio) services allowed: restart, start or stop one add-on named by its slug, each after a clear yes. Every other hassio.* stays refused. */
const HASSIO_ADDON_CONFIRM = new Set(['hassio.addon_restart', 'hassio.addon_start', 'hassio.addon_stop', 'hassio.app_restart', 'hassio.app_start', 'hassio.app_stop']); // app_* is HA 2026's new name for the same calls
const ADDON_SLUG = /^[a-z0-9_]{1,80}$/;
const DENY_SERVICES = new Set(['homeassistant.stop', 'homeassistant.set_location', 'persistent_notification.dismiss_all', 'device_tracker.see']);
/** Whole domains where every write is security-relevant. HA_MCP_CONFIRM_DOMAINS can add to this list, never shorten it. */
const CONFIRM_DOMAINS = new Set(['lock', 'alarm_control_panel', 'siren', 'valve', 'lawn_mower', ...EXTRA_CONFIRM_DOMAINS]);
const CONFIRM_SERVICES = new Set(['homeassistant.restart', 'homeassistant.reload_all', 'homeassistant.reload_core_config', 'automation.reload', 'script.reload', 'scene.reload', 'homeassistant.reload_config_entry', 'update.install', 'button.press:restart',
  // these create or change what a scene or group contains, so their real targets are not the entities the call names
  'scene.create', 'scene.delete', 'group.set', 'group.remove']);
/** Domains that hand free text to another assistant, which then acts with its own permissions: always a clear yes first. */
const CONFIRM_ANY_DOMAINS = new Set(['conversation', 'ai_task', 'google_assistant_sdk', 'alexa_devices', 'openai_conversation', 'google_generative_ai_conversation']);
/** Domains that talk to a radio or a board directly. The target is an address or a user-written action, so these rules cannot see what it reaches. */
const RAW_DOMAINS = new Set(['zha', 'zwave_js', 'matter', 'deconz', 'modbus', 'knx', 'esphome']);
/** The services of the script domain itself; any other script.<name> starts the script of that name. */
const SCRIPT_SERVICES = new Set(['turn_on', 'turn_off', 'toggle', 'reload']);
/** Entity domains that are sensitive wherever they turn up: as a target, inside a group or scene, or named in service data. */
const SENSITIVE_MEMBER_DOMAINS = new Set(['lock', 'alarm_control_panel', 'siren', 'valve', 'lawn_mower', 'camera', ...EXTRA_CONFIRM_DOMAINS]);
const ENTITY_ID_RE = /^[a-z][a-z0-9_]*\.[a-z0-9_]+$/;
const GARAGE_CLASSES = new Set(['garage', 'gate', 'door']);
const SECURITY_NAME = /\b(alarms?|security|sirens?|cameras?|cams?|doorbells?|motion detection|person detection|antitheft|anti theft|guard|locks?|intrusion|surveillance|privacy|recording|rtsp|reolink|floodlight detection)\b/i;
/** Names that say a thing opens, unlocks or disarms. For a script, a scene or a relay the name is the only clue there is. */
const OPENS_NAME = /\b(unlock|unlatch|disarm|opener|garage doors?|gates?|(open|close|raise|lower)( \w+){0,3} (garage|doors?|gates?))\b/i;
/** ... unless it is plainly something beside the door: a light, a sensor, a reminder. */
const BESIDE_DOOR = /\b(lights?|lamps?|led|sensor|reminder|notification|notify|alert)\b/i;
const opensSomething = (text: string) => OPENS_NAME.test(text) && (/\b(unlock|unlatch|disarm|opener)\b/i.test(text) || !BESIDE_DOOR.test(text));
/** Buttons that restart, reset or wipe a device: one press is not undoable. */
const RISKY_BUTTON = /\b(restart|reboot|factory|reset|format|erase|wipe|shut ?down|power off|unpair|remove|garage|gate|opener|unlock|unlatch|siren|alarm|disarm)\b/i;
/** Services that make a speaker talk. At night they need a clear yes: someone is asleep. */
const truthy = (v: unknown) => v === true || v === 1 || (typeof v === 'string' && ['true', '1', 'on', 'yes'].includes(v.trim().toLowerCase()));
const isTtsMedia = (id: unknown) => typeof id === 'string' && /^media-source:\/\/tts\b|\/api\/tts_proxy\/|^tts:/i.test(id.trim());
const isSpeech = (a: PlannedAction) => a.domain === 'tts' || a.domain === 'assist_satellite'
  || (a.domain !== 'script' && /^(say|speak|announce|.*_say|.*_announcement)$/.test(a.service))
  || (a.domain === 'notify' && ['tts', 'announce'].includes(String(a.data?.data?.type ?? '')))
  || (a.domain === 'media_player' && a.service === 'play_media' && (truthy(a.data?.announce) || isTtsMedia(a.data?.media_content_id) || isTtsMedia(a.data?.media?.media_content_id)));
/** Quiet hours (default 22:00 to 07:00, HA_MCP_QUIET_HOURS), on the clock of HA_MCP_TZ or, when that is unset, of the machine this server runs on. */
const hourIn = (now: Date): number => {
  if (!TIME_ZONE) return now.getHours();
  return Number(new Intl.DateTimeFormat('en-US', { timeZone: TIME_ZONE, hourCycle: 'h23', hour: '2-digit' }).format(now)) % 24;
};
export const quietHours = (now = new Date()): boolean => { const h = hourIn(now), [from, to] = QUIET_HOURS; return from === to ? false : from < to ? h >= from && h < to : h >= from || h < to; };
const hh = (n: number) => `${String(n).padStart(2, '0')}:00`;
const ON_SERVICES = new Set(['turn_on', 'enable_motion_detection', 'lock', 'alarm_arm_home', 'alarm_arm_away', 'alarm_arm_night', 'alarm_arm_vacation', 'alarm_arm_custom_bypass']);
/** Security helpers where ON is the dangerous direction ("Siren on event", "Privacy mode", "Mute alerts", an opener). */
const DANGEROUS_ON = /\b(siren|privacy|mute|muted|disable|disabled|bypass|garage|gate|opener|unlock|silent|silence|snooze|pause|sleep)\b/i;
const spaced = (v: { name: string; entity_id: string }) => `${v.name} ${v.entity_id.replace(/[._]/g, ' ')}`;

interface Policy { deny_entities: string[]; confirm_entities: string[]; allow_entities: string[] }
let policy: Policy = { deny_entities: [], confirm_entities: [], allow_entities: [] };
let policyMtime = -1;
/** Why policy.json could not be used, or null. A broken file must never read as "no rules": every write is refused until it is fixed. */
let policyError: string | null = null;
const POLICY_KEYS = ['deny_entities', 'confirm_entities', 'allow_entities'] as const;
function loadPolicy(): Policy {
  let m = 0; try { m = statSync(POLICY_FILE).mtimeMs; } catch { /* no policy file: no extra rules */ }
  if (m !== policyMtime) {
    policyMtime = m; policyError = null;
    const next: Policy = { deny_entities: [], confirm_entities: [], allow_entities: [] };
    if (m) try {
      const j = JSON.parse(readFileSync(POLICY_FILE, 'utf8'));
      if (!j || typeof j !== 'object' || Array.isArray(j)) throw new Error('it must be one JSON object');
      for (const k of POLICY_KEYS) if (j[k] !== undefined) { if (!Array.isArray(j[k]) || j[k].some((x: unknown) => typeof x !== 'string')) throw new Error(`"${k}" must be a list of entity ids or patterns`); next[k] = j[k]; }
    } catch (e) { policyError = String((e as Error).message).split('\n')[0]!.slice(0, 160); }
    policy = next;
  }
  return policy;
}
/** The policy.json pattern that denies this entity, if any (for writes that are not service calls, such as an automation that names it). */
export const deniedByPolicy = (id: string): boolean => matches(loadPolicy().deny_entities, id);
function glob(pattern: string, id: string): boolean {
  return new RegExp('^' + pattern.split('*').map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$').test(id);
}
const matches = (list: string[], id: string) => list.some((p) => glob(p, id));

/** True when an entity belongs to the security surface: cameras, alarm, locks, sirens, and their helper switches. */
export function isSecurityEntity(v: EntityView, peers?: (deviceId: string) => string[]): boolean {
  if (['lock', 'alarm_control_panel', 'siren', 'camera'].includes(v.domain)) return true;
  if (v.domain === 'cover' && GARAGE_CLASSES.has(String(v.attributes?.device_class ?? ''))) return true;
  if (v.domain === 'cover' && /\b(garage|gate)\b/i.test(spaced(v))) return true;
  if (SECURITY_NAME.test(spaced(v))) return true;
  if (v.device_id && peers) { const doms = peers(v.device_id); if (doms.some((d) => d === 'camera' || d === 'lock' || d === 'alarm_control_panel')) return true; }
  return false;
}

/** Why an entity that is not the direct target (a group or scene member, or an id named in service data) is sensitive, or null. */
function sensitiveIndirect(id: string, peers?: (deviceId: string) => string[], lookup?: (id: string) => EntityView | undefined): string | null {
  const dom = id.split('.')[0]!;
  if (SENSITIVE_MEMBER_DOMAINS.has(dom)) return `a ${dom.replace(/_/g, ' ')}`;
  const v = lookup?.(id);
  if (v ? isSecurityEntity(v, peers) : (dom === 'cover' && /\b(garage|gate|door)\b/i.test(id.replace(/[._]/g, ' '))) || SECURITY_NAME.test(id.replace(/[._]/g, ' '))) return dom === 'cover' ? 'a garage door or gate' : 'camera or security equipment';
  return null;
}
/** Members of group and scene entities, followed a few levels down (a group of groups), bounded. */
function membersOf(entities: EntityView[], lookup?: (id: string) => EntityView | undefined): Map<string, string> {
  const out = new Map<string, string>(); const seen = new Set(entities.map((e) => e.entity_id));
  let level: { via: string; ids: unknown }[] = entities.map((e) => ({ via: e.entity_id, ids: e.attributes?.entity_id }));
  for (let depth = 0; depth < 4 && level.length && out.size < 400; depth++) {
    const next: typeof level = [];
    for (const { via, ids } of level) for (const id of Array.isArray(ids) ? ids : []) {
      if (typeof id !== 'string' || seen.has(id) || out.size >= 400) continue;
      seen.add(id); out.set(id, via);
      const m = lookup?.(id)?.attributes?.entity_id; if (Array.isArray(m)) next.push({ via, ids: m });
    }
    level = next;
  }
  return out;
}
/** Entity ids that appear anywhere in service data, as keys or values (scene.apply {entities:{...}}, snapshot lists, templated targets). */
export function idsInData(data: unknown): string[] {
  const out = new Set<string>(); let budget = 2000;
  const walk = (v: unknown, depth: number): void => {
    if (budget-- <= 0 || depth > 8) return;
    if (typeof v === 'string') { for (const part of v.length < 2000 ? v.split(/[\s,;'"()[\]{}]+/) : []) if (ENTITY_ID_RE.test(part)) out.add(part); return; }
    if (Array.isArray(v)) { for (const x of v) walk(x, depth + 1); return; }
    if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { if (ENTITY_ID_RE.test(k)) out.add(k); walk(x, depth + 1); }
  };
  walk(data, 0);
  return [...out];
}

export function classify(a: PlannedAction, peers?: (deviceId: string) => string[], lookup?: (id: string) => EntityView | undefined): Verdict {
  const full = `${a.domain}.${a.service}`;
  // script.<name> starts that script without naming it as a target: judge it as the script it is
  if (a.domain === 'script' && !SCRIPT_SERVICES.has(a.service)) {
    const id = `script.${a.service}`;
    a = { ...a, entities: [...a.entities, lookup?.(id) ?? { entity_id: id, domain: 'script', name: a.service.replace(/_/g, ' '), state: 'unknown', attributes: {}, area_id: null, area: null, floor: null, device_id: null, device: null, aliases: [], labels: [], hidden: false, category: null, last_changed: '' }] };
  }
  if (READ_ONLY) return { level: 'deny', reason: 'this server is in read-only mode (HA_MCP_READONLY=1)' };
  if (HASSIO_ADDON_CONFIRM.has(full)) {
    const key = a.service.startsWith('app_') ? 'app' : 'addon', keys = Object.keys(a.data ?? {}), slug = a.data?.[key];
    if (a.entities.length || keys.length !== 1 || keys[0] !== key || typeof slug !== 'string' || !ADDON_SLUG.test(slug)) return { level: 'deny', reason: `${full} takes only data {"${key}": "<add-on slug>"} through this server` };
    return { level: 'confirm', reasons: [`${full} ${a.service.replace(/^(addon|app)_/, '')}s the ${slug} add-on`] };
  }
  if (DENY_DOMAINS.has(a.domain)) return { level: 'deny', reason: a.domain === 'hassio' ? `${full} is not available through this server (only add-on restart, start and stop are, with a yes)` : `${a.domain}.* is not available through this server` };
  if (DENY_SERVICES.has(full)) return { level: 'deny', reason: `${full} is not available through this server` };
  const p = loadPolicy();
  if (policyError) return { level: 'deny', reason: `policy.json cannot be read, so its rules cannot be applied and nothing is changed until it is fixed: ${policyError}` };
  const denied = a.entities.filter((e) => matches(p.deny_entities, e.entity_id));
  if (denied.length) return { level: 'deny', reason: `blocked by policy.json: ${denied.map((e) => e.entity_id).join(', ')}` };

  const reasons: string[] = [];
  if (CONFIRM_SERVICES.has(full) || a.service.startsWith('reload')) reasons.push(`${full} affects the whole system`);
  if (CONFIRM_DOMAINS.has(a.domain)) reasons.push(`${a.domain} is a security domain`);
  if (CONFIRM_ANY_DOMAINS.has(a.domain)) reasons.push(`${full} hands a free-text request to another assistant, which acts on its own`);
  if (RAW_DOMAINS.has(a.domain)) reasons.push(`${full} talks to devices directly, so what it reaches cannot be checked`);
  if (full === 'media_player.play_media' && /^(custom|routine|skill)$/i.test(String(a.data?.media_content_type ?? ''))) reasons.push('this hands a spoken command or routine to a voice assistant');
  if (!a.entities.length && !reasons.length && opensSomething(a.service.replace(/_/g, ' '))) reasons.push(`${full} looks like it opens, unlocks or disarms something`);
  // what the call really reaches: members of the groups and scenes it targets, and any entity named inside its data
  const members = membersOf(a.entities, lookup);
  for (const [id, via] of members) {
    if (matches(p.deny_entities, id)) return { level: 'deny', reason: `blocked by policy.json: ${id} (inside ${via})` };
    if (matches(p.allow_entities, id)) continue;
    const why = matches(p.confirm_entities, id) ? 'marked confirm in policy.json' : sensitiveIndirect(id, peers, lookup);
    if (why) reasons.push(`${via} contains ${id}, ${why}`);
  }
  const direct = new Set(a.entities.map((e) => e.entity_id));
  for (const id of idsInData(a.data)) {
    if (direct.has(id)) continue;
    if (matches(p.deny_entities, id)) return { level: 'deny', reason: `blocked by policy.json: ${id} (named in the service data)` };
    const why = matches(p.confirm_entities, id) ? 'marked confirm in policy.json' : sensitiveIndirect(id, peers, lookup);
    if (why) reasons.push(`the service data names ${id}, ${why}`);
  }
  for (const e of a.entities) {
    if (matches(p.allow_entities, e.entity_id)) continue;
    if (matches(p.confirm_entities, e.entity_id)) { reasons.push(`${e.entity_id} is marked confirm in policy.json`); continue; }
    if (CONFIRM_DOMAINS.has(e.domain)) { if (!CONFIRM_DOMAINS.has(a.domain)) reasons.push(`${e.entity_id} is a ${e.domain}`); continue; }
    if (e.domain === 'cover' && isSecurityEntity(e)) { reasons.push(`${e.entity_id} is a garage door or gate`); continue; }
    // running a script or scene is never "just switching it on": what it does is hidden behind its name
    if ((e.domain === 'script' || e.domain === 'scene') && a.service !== 'turn_off' && (SECURITY_NAME.test(spaced(e)) || opensSomething(spaced(e)))) { reasons.push(`${e.entity_id} looks like it acts on a lock, door, garage, alarm or camera`); continue; }
    if (['switch', 'input_boolean', 'remote'].includes(e.domain) && opensSomething(spaced(e))) { reasons.push(`${e.entity_id} looks like it operates a door, gate or lock`); continue; }
    if (isSecurityEntity(e, peers)) {
      // switching security gear ON (or arming) is fine; anything that could turn it off or change it needs confirmation
      if (!ON_SERVICES.has(a.service)) reasons.push(`${e.entity_id} is camera or security equipment and "${a.service}" can disable or change it`);
      else if (e.domain !== 'camera' && DANGEROUS_ON.test(spaced(e))) reasons.push(`${e.entity_id} is security equipment where switching it on is the risky direction`);
    }
  }
  if (a.domain === 'automation' && ['turn_off', 'toggle'].includes(a.service)) {
    for (const e of a.entities) if (SECURITY_NAME.test(spaced(e)) || /\b(alert|away|presence leave|person)\b/i.test(spaced(e))) reasons.push(`${e.entity_id} looks like a security or alert automation`);
  }
  if (a.domain === 'automation' && a.service === 'trigger') {
    // triggering skips the automation's own conditions: one that unlocks, opens or disarms must not fire on a first call
    for (const e of a.entities) if (/\b(unlock|lock|garage|gate|opener|alarm|disarm|siren|door)\b/i.test(spaced(e))) reasons.push(`${e.entity_id} looks like it acts on a lock, door, garage, alarm or siren`);
  }
  if ((a.domain === 'button' || a.domain === 'input_button') && a.service === 'press') {
    for (const e of a.entities) if (RISKY_BUTTON.test(spaced(e))) reasons.push(`${e.entity_id} restarts, resets or operates a door`);
  }
  if (isSpeech(a) && quietHours()) reasons.push(`it is night (${hh(QUIET_HOURS[0])} to ${hh(QUIET_HOURS[1])}) and this speaks out loud in the house`);
  // a group or scene counts as what is in it
  const isGroup = (v?: EntityView) => Array.isArray(v?.attributes?.entity_id) && v!.attributes.entity_id.length > 0;
  const reached = new Set([...a.entities.filter((e) => !isGroup(e)).map((e) => e.entity_id), ...[...members.keys()].filter((id) => !isGroup(lookup?.(id)))]);
  if (reached.size > LIMITS.bulkConfirm) reasons.push(`this touches ${reached.size} entities at once (more than ${LIMITS.bulkConfirm})`);
  if (a.domain === 'homeassistant' && ['turn_off', 'toggle'].includes(a.service) && !a.entities.length) reasons.push('homeassistant.turn_off without explicit entities');
  return reasons.length ? { level: 'confirm', reasons: [...new Set(reasons)] } : { level: 'allow' };
}

// ---------- confirmation tokens ----------
const KEY = randomBytes(32); // per process: a restart invalidates pending confirmations, which is the safe direction
function canonical(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'null';
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
  return '{' + Object.keys(v as object).sort().map((k) => JSON.stringify(k) + ':' + canonical((v as any)[k])).join(',') + '}';
}
const mac = (payload: string, exp: number) => createHmac('sha256', KEY).update(`${exp}|${payload}`).digest('base64url').slice(0, 22);

/** Token bound to the exact action (any change in what would run invalidates it). */
export function issueConfirmToken(action: unknown, now = Date.now()): { token: string; expiresAt: string } {
  const exp = now + LIMITS.confirmTtlMs;
  return { token: `${exp.toString(36)}.${mac(canonical(action), exp)}`, expiresAt: new Date(exp).toISOString() };
}
/** Tokens that already approved one run, until they would have expired anyway: an approval is good for exactly one action. */
const usedTokens = new Map<string, number>();
/** Checks a token and, unless `spend` is false, uses it up. Callers that can still be refused after the check (rate limit, log not writable) check first and call spendConfirmToken last, so a yes is only used up by a run. */
export function checkConfirmToken(token: unknown, action: unknown, now = Date.now(), spend = true): { ok: true } | { ok: false; error: string } {
  if (typeof token !== 'string' || !/^[0-9a-z]+\.[A-Za-z0-9_-]{22}$/.test(token)) return { ok: false, error: 'missing or malformed confirm_token: call once without confirm to get the preview and its token' };
  const exp = parseInt(token.split('.')[0]!, 36);
  if (!Number.isFinite(exp) || exp < now) return { ok: false, error: 'confirm_token expired: ask for the preview again' };
  if (!safeEqual(token.split('.')[1]!, mac(canonical(action), exp))) return { ok: false, error: 'confirm_token does not match this exact action (the target or parameters changed since the preview): ask for the preview again' };
  for (const [t, e] of usedTokens) if (e < now) usedTokens.delete(t);
  if (usedTokens.has(token)) return { ok: false, error: 'confirm_token was already used once: an approval covers one action. Ask for the preview again and get a fresh yes' };
  if (spend) spendConfirmToken(token);
  return { ok: true };
}
/** Marks a token as used. Entries leave when they would have expired; the write limits keep the map far below any size that matters. */
export function spendConfirmToken(token: unknown): void { usedTokens.set(String(token), parseInt(String(token).split('.')[0]!, 36)); }
