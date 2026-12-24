// Intents turned into a previewed plan that runs only when asked.
//   buildPlan: what the person said (or explicit steps) -> ordered steps, what is skipped and why, what needs a yes.
//              Building a plan changes nothing in the house.
//   runPlan:   runs a stored plan by id. Every step goes through executeAction (the one write path) WITHOUT confirm,
//              so anything the safety rules call sensitive comes back as needs_confirmation with its own token and is
//              never run from here. Plans expire, run once, and are re-checked against current state at run time.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { audit } from '../audit.js';
import { executeAction, verdictFor } from '../actions.js';
import { LIMITS } from '../config.js';
import { currentCtx } from '../context.js';
import { describe, norm, type EntityView, type Home } from '../home.js';
import type { Deps } from '../toolkit.js';
import { OUTDOOR, clock, findRoom, isPlainSwitch, isRealLamp, list, objectId, occupancyOf, plural, takeSnap, type Room, type Snap } from './util.js';

export interface PlanStep {
  id: string; label: string; domain: string; service: string; entity_ids: string[]; names: string[]; data: Record<string, any>;
  why: string; optional: boolean; gate: 'allow' | 'confirm'; reasons?: string[]; source: 'house' | 'generic' | 'agent';
}
export interface Skip { what: string; why: string; entity_ids?: string[] }
export interface Plan {
  id: string; intent: string; said: string; room: string | null; created_at: string; expires_at: string;
  steps: PlanStep[]; skipped: Skip[]; notes: string[]; suggestions: string[]; client: string; used_at?: string;
}
export interface StepInput { entity: string | string[]; action: string; data?: Record<string, unknown>; why?: string; optional?: boolean }
export interface PlanArgs { intent?: string; steps?: StepInput[]; room?: string; keep_on?: string | string[]; allow_audio_changes?: boolean }

export const INTENTS: Record<string, string> = {
  bedtime: '"I\'m heading to bed", "goodnight"', morning: '"good morning", "I\'m up"', leaving: '"I\'m leaving", "heading out"', arriving: '"I\'m home", "just got back"',
  movie: '"movie time", "watching TV"', focus: '"focus", "work mode"', relax: '"relax", "wind down"', all_off: '"everything off except the bedroom", "all lights off"',
};
export function detectIntent(text: string): string | null {
  const t = ` ${norm(text)} `;
  if (/ (everything|all|every light|all lights|all the lights|the lights|lights) (is |are |go |goes |turned |switched )?off /.test(t) || / (turn|switch|shut) (off )?(everything|all|every light|all lights|all the lights)( off)? /.test(t)) return 'all_off';
  if (/ (bed|bedtime|goodnight|good night|going to sleep|to sleep|turning in|night night|sleep time) /.test(t)) return 'bedtime';
  if (/ (good morning|morning|wake up|waking up|im up|i am up|im awake) /.test(t)) return 'morning';
  if (/ (im home|i am home|im back|i am back|back home|got home|arriving|arrived|arrive|home now|welcome home) /.test(t)) return 'arriving';
  if (/ (leaving|heading out|going out|im off|i am off|head out|leave|im out|goodbye|bye|away) /.test(t)) return 'leaving';
  if (/ (movie|film|cinema|tv time|watching tv|watch tv|netflix|movie night) /.test(t)) return 'movie';
  if (/ (focus|concentrate|deep work|work mode|study|time to work) /.test(t)) return 'focus';
  if (/ (relax|unwind|chill|wind down|winding down) /.test(t)) return 'relax';
  return null;
}

// ---------- what a service would change ----------
/** false when the entity is already where the service would put it (so the step would be a no-op). */
export function needsChange(service: string, v: EntityView, data: Record<string, any>): boolean {
  const s = v.state;
  if (v.domain === 'scene' || v.domain === 'script') return true;
  if (service === 'turn_off') return s !== 'off' && s !== 'standby';
  if (service === 'turn_on') return Object.keys(data).length > 0 || s !== 'on';
  if (service === 'lock') return s !== 'locked';
  if (service === 'unlock') return s !== 'unlocked';
  if (service === 'close_cover') return s !== 'closed';
  if (service === 'open_cover') return s !== 'open';
  if (service === 'media_pause') return s === 'playing';
  if (service === 'media_play') return s !== 'playing';
  if (service === 'alarm_disarm') return s !== 'disarmed';
  if (service.startsWith('alarm_arm_')) return s !== service.replace('alarm_arm_', 'armed_');
  return true;
}
const AUDIO = /^(volume_|join$|unjoin$|select_sound_mode$|snapshot$|restore$)/;
const hay = (v: EntityView) => `${v.name} ${objectId(v.entity_id).replace(/_/g, ' ')}`;
function labelOf(domain: string, service: string, names: string[], data: Record<string, any>): string {
  const who = list(names, 4);
  const extra = data.brightness_pct !== undefined ? ` to ${data.brightness_pct}%` : '';
  if (domain === 'script') return `Run script ${who}`;
  if (domain === 'scene') return `Activate scene ${who}`;
  if (service === 'turn_on') return `Turn on ${who}${extra}`;
  if (service === 'turn_off') return `Turn off ${who}`;
  if (service === 'media_pause') return `Pause ${who}`;
  if (service === 'play_media') return `Play ${String(data.media_content_id ?? 'music').slice(0, 60)} on ${who}`;
  if (service === 'lock' || service === 'unlock') return `${service === 'lock' ? 'Lock' : 'Unlock'} ${who}`;
  if (service === 'close_cover' || service === 'open_cover') return `${service === 'close_cover' ? 'Close' : 'Open'} ${who}`;
  if (service.startsWith('alarm_')) return `${service.replace('alarm_', '').replace(/_/g, ' ')} ${who}`.replace(/^./, (c) => c.toUpperCase());
  return `${domain}.${service} on ${who}`;
}

class Builder {
  steps: PlanStep[] = []; skipped: Skip[] = []; notes: string[] = []; suggestions: string[] = [];
  constructor(public snap: Snap, public keep: Set<string>) {}
  add(domain: string, service: string, entities: EntityView[], data: Record<string, any>, why: string, o: { optional?: boolean; source?: PlanStep['source'] } = {}): void {
    const seen = new Set<string>(); const ents = entities.filter((e) => !seen.has(e.entity_id) && seen.add(e.entity_id));
    const kept = ents.filter((e) => this.keep.has(e.entity_id));
    if (kept.length) this.skipped.push({ what: labelOf(domain, service, kept.map((e) => e.name), data), why: 'you asked to leave this alone', entity_ids: kept.map((e) => e.entity_id) });
    const dead = ents.filter((e) => e.state === 'unavailable' && !this.keep.has(e.entity_id));
    if (dead.length) this.skipped.push({ what: labelOf(domain, service, dead.map((e) => e.name), data), why: 'unavailable right now: a command would do nothing', entity_ids: dead.map((e) => e.entity_id) });
    const live = ents.filter((e) => e.state !== 'unavailable' && !this.keep.has(e.entity_id));
    const noop = live.filter((e) => !needsChange(service, e, data));
    if (noop.length && o.source === 'agent') this.skipped.push({ what: labelOf(domain, service, noop.map((e) => e.name), data), why: `already ${describe(noop[0]!)}`, entity_ids: noop.map((e) => e.entity_id) });
    const need = live.filter((e) => needsChange(service, e, data));
    if (!need.length) return;
    const push = (es: EntityView[]) => {
      const v = verdictFor(this.snap.home, { domain, service, entities: es, data });
      if (v.level === 'deny') { this.skipped.push({ what: labelOf(domain, service, es.map((e) => e.name), data), why: `not allowed: ${v.reason}`, entity_ids: es.map((e) => e.entity_id) }); return; }
      this.steps.push({ id: '', label: labelOf(domain, service, es.map((e) => e.name), data), domain, service, entity_ids: es.map((e) => e.entity_id), names: es.map((e) => e.name), data, why, optional: !!o.optional, gate: v.level, reasons: v.level === 'confirm' ? v.reasons : undefined, source: o.source ?? 'generic' });
    };
    // sensitive entities become one step each, so the person approves them one by one
    const sensitive = need.filter((e) => verdictFor(this.snap.home, { domain, service, entities: [e], data }).level !== 'allow');
    const plain = need.filter((e) => !sensitive.includes(e));
    if (plain.length) push(plain); // never split to slip under the bulk limit: a step that large gates as "confirm" like any other
    for (const e of sensitive) push([e]);
  }
}

// ---------- plan store (process-wide: the MCP server object is rebuilt per request) ----------
const KEY = randomBytes(32); // a restart forgets every pending plan, which is the safe direction
const plans = new Map<string, Plan>();
const ID_RE = /^p_([0-9a-z]{6,12})_([0-9a-f]{12})\.([A-Za-z0-9_-]{16})$/;
const sign = (body: string) => createHmac('sha256', KEY).update(body).digest('base64url').slice(0, 16);
function newPlanId(expMs: number): string { const body = `p_${expMs.toString(36)}_${randomBytes(6).toString('hex')}`; return `${body}.${sign(body)}`; }
function prune(now: number): void {
  for (const [id, p] of plans) if (Date.parse(p.expires_at) < now - 3_600_000) plans.delete(id);
  while (plans.size > 100) plans.delete(plans.keys().next().value as string);
}
/** Looks a plan up by id, refusing anything malformed, forged, expired or already used. */
export function getPlan(id: string, now = clock.now()): { ok: true; plan: Plan } | { ok: false; error: string } {
  const m = ID_RE.exec(String(id ?? ''));
  if (!m) return { ok: false, error: 'that is not a plan id: call ha_plan first and pass its plan_id unchanged' };
  const body = id.slice(0, id.lastIndexOf('.')); const want = Buffer.from(sign(body)); const got = Buffer.from(m[3]!);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return { ok: false, error: 'plan id not recognised (altered, or issued before the server restarted): call ha_plan again' };
  if (parseInt(m[1]!, 36) < now) return { ok: false, error: 'this plan has expired: the house may have changed since the preview, so call ha_plan again and show the new plan' };
  const plan = plans.get(id);
  if (!plan) return { ok: false, error: 'plan not found (already cleaned up): call ha_plan again' };
  if (plan.used_at) return { ok: false, error: `this plan already ran at ${plan.used_at}: a plan runs once. Call ha_plan again for a fresh preview` };
  return { ok: true, plan };
}

// ---------- building ----------
export function buildPlan(snap: Snap, _deps: Deps, args: PlanArgs): { ok: true; plan: Plan; stored: boolean } | { ok: false; error: string; data?: Record<string, unknown> } {
  const { home, cfg } = snap;
  const said = String(args.intent ?? '').trim().slice(0, 300);
  const intent = args.steps?.length ? 'steps' : detectIntent(said);
  if (!intent) return { ok: false, error: `I do not have a routine for "${said || '(nothing)'}". Known intents: ${Object.entries(INTENTS).map(([k, v]) => `${k} (${v})`).join('; ')}. For anything else pass "steps": [{ "entity": "...", "action": "turn_on" | "turn_off" | "run" | "activate" | "pause" | "lock" | "close" | "domain.service" }].`, data: { intents: Object.keys(INTENTS) } };

  // what to leave alone: keep_on plus "except ..." in the sentence
  const keep = new Set<string>(); const keepNames: string[] = [];
  const phrases = [...(Array.isArray(args.keep_on) ? args.keep_on : args.keep_on ? [args.keep_on] : [])];
  const ex = /\b(?:except(?: for)?|but not|other than|apart from|besides|but leave|but keep)\b(.+)$/i.exec(said);
  if (ex && intent !== 'steps') phrases.push(...ex[1]!.split(/,|\band\b/).map((s) => s.trim()).filter(Boolean));
  for (const raw of phrases) {
    const p = raw.replace(/^(for|in)\s+/i, '').replace(/^(the|my)\s+/i, '').replace(/\s+(on|alone)$/i, '').replace(/\s+(lights?|lamps?)$/i, '').trim() || raw;
    const room = findRoom(snap, p);
    if (room) { for (const e of room.entities) keep.add(e.entity_id); keepNames.push(room.name); continue; }
    let r = home.resolveOne(p); if (!r.ok) r = home.resolveOne(raw);
    if (!r.ok) return { ok: false, error: `I could not tell what to leave alone: "${raw}"${r.reason === 'ambiguous' ? ` matches ${r.candidates.map((c) => c.entity_id).join(', ')}` : ' matches no room or entity'}. Pass keep_on with a room name or entity id.`, data: { candidates: r.candidates } };
    for (const e of r.entities) { keep.add(e.entity_id); keepNames.push(e.name); }
  }
  const b = new Builder(snap, keep);
  const saidNorm = ` ${norm(said.replace(/\b(?:except|but not|other than|apart from|besides|but leave|but keep)\b.+$/i, ''))} `;
  const textRoom = [...snap.rooms].sort((x, y) => y.name.length - x.name.length).find((r) => saidNorm.includes(` ${norm(r.name)} `)) ?? null;
  const argRoom = args.room ? findRoom(snap, args.room) : null;
  if (args.room && !argRoom) return { ok: false, error: `No room matches "${args.room}". Rooms: ${snap.rooms.map((r) => r.name).join(', ')}.` };
  const roomLike = (re: RegExp) => snap.rooms.find((r) => re.test(r.name)) ?? null;
  const occupied = snap.rooms.filter((r) => { const o = occupancyOf(snap, r); return o.known && o.occupied; });
  const find = (domains: string[], re: RegExp, not?: RegExp) => snap.all.filter((v) => domains.includes(v.domain) && v.state !== 'unavailable' && re.test(hay(v)) && !(not && not.test(hay(v))));
  const inRoom = (v: EntityView, room: Room | null) => !!room && snap.roomOf.get(v.entity_id)?.id === room.id;
  const lampsOn = (room: Room) => room.lamps.filter((l) => l.state === 'on');
  const part = snap.part;
  let room: Room | null = argRoom ?? textRoom;

  const lightsOff = (rooms: Room[], why: (r: Room, n: number) => string, skipOutdoor: boolean, includeLoose = true) => {
    const done = new Set<string>();
    const handle = (lamps: EntityView[], label: string, reason: string) => {
      const out = skipOutdoor ? lamps.filter((l) => OUTDOOR.test(l.name) || OUTDOOR.test(label)) : [];
      if (out.length) b.skipped.push({ what: `Turn off ${list(out.map((l) => l.name), 4)}`, why: 'outdoor light, usually on a schedule: left as it is (name it to include it)', entity_ids: out.map((l) => l.entity_id) });
      b.add('light', 'turn_off', lamps.filter((l) => !out.includes(l)), {}, reason);
      for (const l of lamps) done.add(l.entity_id);
    };
    for (const r of rooms) { const on = lampsOn(r); if (on.length) handle(on, r.name, why(r, on.length)); }
    const loose = includeLoose ? snap.all.filter((v) => isRealLamp(v) && v.state === 'on' && !snap.roomOf.has(v.entity_id) && !done.has(v.entity_id)) : [];
    if (loose.length) handle(loose, '', `${plural(loose.length, 'light')} on that ${loose.length === 1 ? 'is' : 'are'} not assigned to a room`);
  };
  const pauseMedia = (except: Room[], why: string, optional = false) => {
    const playing = snap.all.filter((v) => v.domain === 'media_player' && v.state === 'playing' && !except.some((r) => inRoom(v, r)));
    if (playing.length) b.add('media_player', 'media_pause', playing, {}, why, { optional });
  };
  const secure = (arm: boolean) => {
    b.add('lock', 'lock', snap.all.filter((v) => v.domain === 'lock' && v.state === 'unlocked'), {}, 'unlocked right now');
    b.add('cover', 'close_cover', snap.all.filter((v) => v.domain === 'cover' && /garage|gate/i.test(`${v.attributes?.device_class ?? ''} ${v.name}`) && (v.state === 'open' || v.state === 'opening')), {}, 'open right now');
    if (arm) b.add('alarm_control_panel', 'alarm_arm_away', snap.all.filter((v) => v.domain === 'alarm_control_panel' && v.state === 'disarmed'), {}, 'the alarm is disarmed; arm it if you want it armed while away', { optional: true });
  };
  const modeFlags = () => find(['input_boolean'], /\b(bed ?time|sleep(ing)?|night) ?mode\b|\bbedtime\b/i);
  const QUIET = 'Speaker volume and grouping, the thermostat and cameras are left exactly as they are.';

  switch (intent) {
    case 'bedtime': {
      const scripts = find(['script'], /\b(good ?night|goodnight|lights? off|all off|everything off|bed ?time|sleep)\b/i, /\b(cancel|stop|end|wake)\b/i);
      const main = scripts.find((v) => /good ?night|goodnight/i.test(hay(v))) ?? scripts.find((v) => /lights? off|all off|everything off/i.test(hay(v))) ?? scripts[0];
      const beds = snap.rooms.filter((r) => /\b(bed|bedroom|master|nursery)\b/i.test(r.name));
      if (main) {
        b.add('script', 'turn_on', [main], {}, `the house's own goodnight routine (${main.entity_id})`, { source: 'house' });
        for (const s of scripts.filter((x) => x !== main)) b.add('script', 'turn_on', [s], {}, `another bedtime routine the house has (${s.entity_id}); included only if you ask`, { optional: true, source: 'house' });
        pauseMedia(beds, 'still playing outside the bedroom', true);
        b.notes.push(`${main.name} decides which lights go off; the run reports what is still on afterwards.`);
      } else {
        lightsOff(snap.rooms.filter((r) => !beds.includes(r)), (r, n) => `${r.name} has ${plural(n, 'light')} on`, true);
        pauseMedia(beds, 'still playing outside the bedroom');
        const left = beds.filter((r) => lampsOn(r).length);
        if (left.length) b.notes.push(`Left on for you: ${list(left.map((r) => `${r.name} (${plural(lampsOn(r).length, 'light')})`), 3)}. Say "everything off" when you want those off too.`);
      }
      b.add('input_boolean', 'turn_on', modeFlags(), {}, 'tells the house\'s automations it is bedtime', { source: 'house' });
      secure(false);
      b.notes.push(QUIET);
      break;
    }
    case 'morning': {
      const scripts = find(['script'], /\b(good ?morning|wake ?up|morning)\b/i, /\b(cancel|stop)\b/i);
      if (scripts[0]) b.add('script', 'turn_on', [scripts[0]], {}, `the house's own morning routine (${scripts[0].entity_id})`, { source: 'house' });
      b.add('input_boolean', 'turn_off', modeFlags().filter((v) => v.state === 'on'), {}, 'bedtime is over', { source: 'house' });
      b.notes.push('For the morning briefing itself (weather, what was left on, what needs attention) call ha_brief with flavour "morning".', QUIET);
      break;
    }
    case 'leaving': {
      const away = find(['script', 'scene'], /\b(leav\w*|away|goodbye|heading out)\b/i, /\b(cancel|stop)\b/i);
      if (away[0]) b.add(away[0].domain, 'turn_on', [away[0]], {}, `the house's own leaving routine (${away[0].entity_id})`, { source: 'house' });
      else lightsOff(snap.rooms, (r, n) => `${r.name} has ${plural(n, 'light')} on`, true);
      pauseMedia([], 'still playing', !!away[0]);
      for (const s of snap.all.filter((v) => isPlainSwitch(v) && v.state === 'on' && !OUTDOOR.test(v.name)).slice(0, 5)) b.add('switch', 'turn_off', [s], {}, `${s.name} is on; say so if it should go off too`, { optional: true });
      secure(true);
      const cl = snap.all.find((v) => v.domain === 'climate' && v.state !== 'unavailable');
      b.notes.push(`${cl ? `The thermostat stays as it is (${describe(cl)}). ` : ''}Speaker volume and grouping and the cameras are not touched.`);
      break;
    }
    case 'arriving': {
      const hello = find(['script', 'scene'], /\b(arriv\w*|welcome|coming home)\b/i, /\b(cancel|stop)\b/i);
      const sun = snap.byId.get('sun.sun');
      const dark = sun ? sun.state === 'below_horizon' : snap.local.hour < 7 || snap.local.hour >= 18;
      if (hello[0]) b.add(hello[0].domain, 'turn_on', [hello[0]], {}, `the house's own welcome routine (${hello[0].entity_id})`, { source: 'house' });
      else if (dark) {
        const late = part === 'late_night' || part === 'early_morning';
        const entry = snap.all.filter((v) => isRealLamp(v) && (/\b(entry\w*|hall\w*|foyer|mudroom)\b/i.test(v.name) || /\b(entry\w*|hall\w*|foyer|mudroom)\b/i.test(snap.roomOf.get(v.entity_id)?.name ?? '')));
        b.add('light', 'turn_on', entry, {}, 'it is dark: light the way in');
        const main = room ?? roomLike(/living|family|lounge|great room|den/i);
        if (main) {
          const order = late ? ['nightlight', 'night ?time', 'night', 'dim', 'rest', 'sleepy'] : ['relax', 'evening', 'read', 'unwind', 'bright'];
          const scenes = snap.all.filter((v) => v.domain === 'scene' && inRoom(v, main));
          const scene = order.map((w) => scenes.find((s) => new RegExp(`\\b${w}\\b`, 'i').test(s.name))).find(Boolean);
          if (scene) b.add('scene', 'turn_on', [scene], {}, `${main.name} scene that suits ${late ? 'the middle of the night' : 'the evening'} (the house already has it)`, { source: 'house' });
          else b.add('light', 'turn_on', main.lamps.filter((l) => l.state !== 'on'), { brightness_pct: late ? 20 : 60 }, `${main.name} lights at a comfortable level for ${late ? 'the middle of the night' : 'the evening'}`);
          room = main;
        }
      } else b.notes.push('It is light outside, so no lights are planned.');
      b.add('alarm_control_panel', 'alarm_disarm', snap.all.filter((v) => v.domain === 'alarm_control_panel' && v.state.startsWith('armed')), {}, 'the alarm is armed');
      b.notes.push('Unlocking a door is never part of a plan: use ha_security for that.', QUIET);
      break;
    }
    case 'movie': {
      const tv = snap.all.find((v) => v.domain === 'media_player' && v.state !== 'unavailable' && /\btv\b/i.test(`${v.name} ${v.attributes?.device_class ?? ''}`) && snap.roomOf.has(v.entity_id));
      room = room ?? (tv ? snap.roomOf.get(tv.entity_id)! : null) ?? roomLike(/living|family|den|media|theat/i);
      if (!room) return { ok: false, error: `Which room is the movie in? Pass "room". Rooms: ${snap.rooms.map((r) => r.name).join(', ')}.` };
      const R = room;
      const movie = find(['scene'], /\b(movie|cinema|film|tv|couch|theat(er|re))\b/i).filter((s) => inRoom(s, R) || !snap.roomOf.has(s.entity_id));
      const when = part === 'evening' ? /\bevening\b/i : part === 'late_night' ? /\b(late|night)\b/i : /\bday\b/i;
      const dim = snap.all.filter((v) => v.domain === 'scene' && inRoom(v, R) && /\b(dim|relax|unwind|nightlight|rest)\b/i.test(v.name));
      const scene = movie.find((s) => when.test(s.name)) ?? movie[0] ?? dim[0];
      if (scene) b.add('scene', 'turn_on', [scene], {}, `a scene the house already has for this (${scene.entity_id})`, { source: 'house' });
      else if (lampsOn(R).length) b.add('light', 'turn_on', lampsOn(R), { brightness_pct: 15, transition: 3 }, `dim the ${R.name} lights that are on`);
      else b.notes.push(`The ${R.name} lights are already off.`);
      b.add('input_boolean', 'turn_off', find(['input_boolean'], /\b(follow.?me|auto.?lights?|presence.?lights?|motion.?lights?)\b/i).filter((v) => v.state === 'on'), {}, 'presence lighting could undo the scene while you sit still; turn it back on afterwards', { optional: true, source: 'house' });
      b.notes.push('The TV, the speakers, their volume and their grouping stay exactly as they are.');
      break;
    }
    case 'focus': case 'relax': {
      room = room ?? (intent === 'focus' ? roomLike(/office|study|desk|studio/i) : null) ?? (occupied.length === 1 ? occupied[0]! : null) ?? roomLike(/living/i);
      if (!room) return { ok: false, error: `Which room? Pass "room". Rooms: ${snap.rooms.map((r) => r.name).join(', ')}.` };
      const R = room;
      const order = intent === 'focus' ? ['concentrate', 'focus', 'energize', 'work', 'bright', 'read'] : ['relax', 'unwind', 'rest', 'dim'];
      const scenes = snap.all.filter((v) => v.domain === 'scene' && inRoom(v, R));
      const scene = order.map((w) => scenes.find((s) => new RegExp(`\\b${w}\\b`, 'i').test(s.name))).find(Boolean);
      if (scene) b.add('scene', 'turn_on', [scene], {}, `a ${R.name} scene the house already has (${scene.entity_id})`, { source: 'house' });
      else if (R.lamps.length) b.add('light', 'turn_on', intent === 'focus' ? R.lamps : R.lamps.filter((l) => l.state === 'on'), { brightness_pct: intent === 'focus' ? 100 : 40 }, intent === 'focus' ? `bright light in ${R.name} to work by` : `soften the ${R.name} lights that are on`);
      else b.notes.push(`${R.name} has no lights I can set.`);
      if (intent === 'focus') pauseMedia([R], 'playing in another room; pause it if it distracts', true);
      b.notes.push(QUIET);
      break;
    }
    case 'all_off': {
      const lightsOnly = /\blights?\b/i.test(said) && !/\beverything\b/i.test(said);
      // outdoor lights are on a schedule for a reason: they go off only when the person names them or their room
      const outdoorToo = OUTDOOR.test(said) || /\b(outdoors?|outside)\b/i.test(said) || (!!room && OUTDOOR.test(room.name));
      lightsOff(room ? [room] : snap.rooms, (r, n) => `${r.name} has ${plural(n, 'light')} on`, !outdoorToo, !room);
      if (!lightsOnly) {
        pauseMedia([], 'still playing');
        for (const s of snap.all.filter((v) => isPlainSwitch(v) && v.state === 'on' && (outdoorToo || !OUTDOOR.test(v.name))).slice(0, 6)) b.add('switch', 'turn_off', [s], {}, `${s.name} is a switch that is on; included only if you ask`, { optional: true });
      }
      b.notes.push(QUIET);
      break;
    }
    case 'steps': {
      const audioAsked = args.allow_audio_changes === true || /\b(volume|louder|quieter|mute|unmute|group|ungroup|everywhere)\b/i.test(said);
      for (const s of (args.steps ?? []).slice(0, 40)) {
        const what = `${s.action} ${Array.isArray(s.entity) ? s.entity.join(', ') : s.entity}`;
        const r = home.resolveTarget({ entity: s.entity });
        if (!r.ok) { b.skipped.push({ what, why: r.error }); continue; }
        const data = { ...(s.data ?? {}) } as Record<string, any>;
        if (['entity_id', 'area_id', 'device_id', 'floor_id', 'label_id'].some((k) => k in data)) { b.skipped.push({ what, why: 'put targets in "entity", not in data, so the safety checks see them' }); continue; }
        const byDomain = new Map<string, EntityView[]>(); for (const v of r.entities) { const l = byDomain.get(v.domain); if (l) l.push(v); else byDomain.set(v.domain, [v]); }
        for (const [dom, ents] of byDomain) {
          const m = mapAction(dom, s.action);
          if ('error' in m) { b.skipped.push({ what, why: m.error, entity_ids: ents.map((e) => e.entity_id) }); continue; }
          if (m.domain === 'media_player' && AUDIO.test(m.service) && !audioAsked) { b.skipped.push({ what, why: 'this changes speaker volume or grouping, which the person did not ask for (set allow_audio_changes only if they did)', entity_ids: ents.map((e) => e.entity_id) }); continue; }
          b.add(m.domain, m.service, ents, data, String(s.why ?? 'requested').slice(0, 200), { optional: !!s.optional, source: 'agent' });
        }
      }
      break;
    }
  }
  if (keepNames.length) b.notes.unshift(`Left alone as asked: ${list(keepNames, 5)}.`);

  // order: things that run, then things that need a yes, then optional extras
  const ordered = [...b.steps.filter((s) => !s.optional && s.gate === 'allow'), ...b.steps.filter((s) => !s.optional && s.gate === 'confirm'), ...b.steps.filter((s) => s.optional)];
  const cut = ordered.slice(cfg.plan_max_steps);
  for (const s of cut) b.skipped.push({ what: s.label, why: `the plan is capped at ${cfg.plan_max_steps} steps; ask for this separately`, entity_ids: s.entity_ids });
  const steps = ordered.slice(0, cfg.plan_max_steps).map((s, i) => ({ ...s, id: `s${i + 1}` }));
  const reach = new Set(steps.flatMap((s) => (s.optional ? [] : s.entity_ids))).size;
  if (reach > LIMITS.bulkConfirm) b.notes.push(`Altogether this plan changes ${reach} entities. Say that number when you read it back.`);
  const now = snap.now, exp = now + cfg.plan_ttl_minutes * 60_000;
  const plan: Plan = { id: newPlanId(exp), intent, said, room: room?.name ?? null, created_at: new Date(now).toISOString(), expires_at: new Date(exp).toISOString(), steps, skipped: b.skipped, notes: b.notes, suggestions: [...new Set(b.suggestions)], client: currentCtx().client };
  if (!steps.length) return { ok: true, plan, stored: false };
  // the preview is logged like every other preview; if the log cannot be written there is no plan
  audit({ tool: 'ha_plan', result: 'preview', action: 'plan.create', entities: [...new Set(steps.flatMap((s) => s.entity_ids))].slice(0, 60), data: { plan_id: plan.id, intent, steps: steps.length }, note: `plan ${plan.id}${said ? `: ${said}` : ''}` });
  prune(now); plans.set(plan.id, plan);
  return { ok: true, plan, stored: true };
}

function mapAction(domain: string, action: string): { domain: string; service: string } | { error: string } {
  const a = action.trim().toLowerCase().replace(/\s+/g, '_');
  if (/^[a-z_]+\.[a-z0-9_]+$/.test(a)) {
    const [d, s] = a.split('.') as [string, string];
    if (d !== domain && d !== 'homeassistant') return { error: `${a} cannot target a ${domain} entity` };
    return { domain: d, service: s };
  }
  const on = ['turn_on', 'on'].includes(a), off = ['turn_off', 'off'].includes(a);
  if (domain === 'scene') return on || ['activate', 'run', 'apply'].includes(a) ? { domain, service: 'turn_on' } : { error: 'a scene can only be activated' };
  if (domain === 'script') return on || ['run', 'start', 'activate'].includes(a) ? { domain, service: 'turn_on' } : off || a === 'stop' ? { domain, service: 'turn_off' } : { error: 'a script can be run or stopped' };
  if (domain === 'automation' && ['run', 'trigger'].includes(a)) return { domain, service: 'trigger' };
  if (domain === 'lock') return ['lock', 'unlock', 'open'].includes(a) ? { domain, service: a } : { error: 'a lock takes "lock" or "unlock"' };
  if (domain === 'cover') return on || a === 'open' ? { domain, service: 'open_cover' } : off || a === 'close' ? { domain, service: 'close_cover' } : a === 'stop' ? { domain, service: 'stop_cover' } : { error: 'a cover takes "open", "close" or "stop"' };
  if (domain === 'alarm_control_panel') return a === 'disarm' ? { domain, service: 'alarm_disarm' } : /^arm_(home|away|night)$/.test(a) ? { domain, service: `alarm_${a}` } : { error: 'the alarm takes "arm_home", "arm_away", "arm_night" or "disarm"' };
  if (domain === 'media_player' && ['pause', 'play', 'stop'].includes(a)) return { domain, service: `media_${a}` };
  if (on || off || a === 'toggle') return { domain, service: on ? 'turn_on' : off ? 'turn_off' : 'toggle' };
  return { error: `I do not know the action "${action}" for a ${domain}; use turn_on, turn_off, toggle, run, activate, pause, play, lock, unlock, open, close, or "domain.service"` };
}

export function planText(plan: Plan, stored: boolean): string {
  const run = plan.steps.filter((s) => !s.optional && s.gate === 'allow'), conf = plan.steps.filter((s) => !s.optional && s.gate === 'confirm'), opt = plan.steps.filter((s) => s.optional);
  const line = (s: PlanStep) => `${s.id}. ${s.label} (${s.entity_ids.slice(0, 3).join(', ')}${s.entity_ids.length > 3 ? `, +${s.entity_ids.length - 3}` : ''}): ${s.why}`;
  const out: string[] = [];
  if (!stored) out.push(`Nothing to do for "${plan.said || plan.intent}": everything is already as this routine would leave it. Nothing changed.`);
  else out.push(`PREVIEW, nothing has changed. Plan for ${plan.intent === 'steps' ? 'the requested steps' : `"${plan.said}"`} (${plan.intent}${plan.room ? `, ${plan.room}` : ''}), valid until ${plan.expires_at}.`);
  if (run.length) out.push('Will run, in order:', ...run.map(line));
  if (conf.length) out.push('Needs the person\'s yes, one by one (a plan never runs these):', ...conf.map((s) => `${line(s)} [${(s.reasons ?? []).join('; ')}]`));
  if (opt.length) out.push('Optional, only if asked (pass the step ids in include_optional):', ...opt.map((s) => `${line(s)}${s.gate === 'confirm' ? ' [also needs a yes]' : ''}`));
  if (plan.skipped.length) out.push('Skipped:', ...plan.skipped.slice(0, 10).map((k) => `- ${k.what}: ${k.why}`));
  if (plan.notes.length) out.push(...plan.notes);
  if (plan.suggestions.length) out.push('Suggestions (not steps):', ...plan.suggestions.map((s) => `- ${s}`));
  if (stored) out.push(`Tell the person what will happen. When they say go: ha_plan_run plan_id="${plan.id}".`);
  return out.join('\n');
}

// ---------- running ----------
export interface RunArgs { plan_id: string; include_optional?: string[]; only?: string[]; dry_run?: boolean }
export interface StepRun {
  step: string; label: string; action: string; entities: string[];
  status: 'done' | 'unconfirmed' | 'needs_confirmation' | 'skipped' | 'blocked' | 'error' | 'rate_limited' | 'would_run' | 'not_run';
  summary: string; write_id?: string; reasons?: string[]; confirm_token?: string; expires_at?: string; confirm_with?: { tool: string; args: Record<string, unknown> };
}
export interface RunResult {
  plan_id: string; intent: string; status: 'done' | 'partial' | 'needs_confirmation' | 'nothing_to_do' | 'dry_run' | 'failed';
  steps: StepRun[]; write_ids: string[]; undo: string[]; needs_confirmation: StepRun[]; still_on?: { lights: number; rooms: string[] };
}

/** The exact follow-up call that carries a confirmation, for the tool that owns that kind of entity. */
function confirmWith(s: PlanStep, ids: string[], token: string): { tool: string; args: Record<string, unknown> } {
  const one = ids[0]!;
  const sec: Record<string, string> = { lock: 'lock', unlock: 'unlock', open: 'open', alarm_arm_home: 'arm_home', alarm_arm_away: 'arm_away', alarm_arm_night: 'arm_night', alarm_disarm: 'disarm' };
  if (ids.length === 1 && !Object.keys(s.data).length) {
    if ((s.domain === 'lock' || s.domain === 'alarm_control_panel') && sec[s.service]) return { tool: 'ha_security', args: { entity: one, action: sec[s.service], confirm: true, confirm_token: token } };
    if (s.domain === 'siren' && (s.service === 'turn_on' || s.service === 'turn_off')) return { tool: 'ha_security', args: { entity: one, action: s.service === 'turn_on' ? 'siren_on' : 'siren_off', confirm: true, confirm_token: token } };
    if (s.domain === 'cover' && ['open_cover', 'close_cover', 'stop_cover'].includes(s.service)) return { tool: 'ha_cover', args: { entity: one, action: s.service.replace('_cover', ''), confirm: true, confirm_token: token } };
  }
  return { tool: 'ha_call_service', args: { domain: s.domain, service: s.service, entity: ids, ...(Object.keys(s.data).length ? { data: s.data } : {}), confirm: true, confirm_token: token } };
}

export async function runPlan(home: Home, args: RunArgs): Promise<{ ok: true; result: RunResult } | { ok: false; error: string }> {
  const got = getPlan(args.plan_id);
  if (!got.ok) return got;
  const plan = got.plan;
  const valid = new Set(plan.steps.map((s) => s.id));
  const bad = [...(args.only ?? []), ...(args.include_optional ?? [])].filter((id) => !valid.has(id));
  if (bad.length) return { ok: false, error: `no such step in this plan: ${bad.join(', ')}. Steps: ${plan.steps.map((s) => `${s.id} (${s.label})`).join('; ')}` };
  // an optional step runs only when it was asked for by id (in include_optional, or named in only)
  const chosen = plan.steps.filter((s) => (!args.only?.length || args.only.includes(s.id)) && (!s.optional || !!args.include_optional?.includes(s.id) || !!args.only?.includes(s.id)));
  if (!args.dry_run) plan.used_at = new Date(clock.now()).toISOString(); // claimed before the first write: a plan never runs twice

  const runs: StepRun[] = []; let limited = false;
  for (const [i, s] of chosen.entries()) {
    const action = `${s.domain}.${s.service}`;
    const base = { step: s.id, label: s.label, action, entities: s.entity_ids };
    if (limited) { runs.push({ ...base, status: 'not_run', summary: 'Not run: the write rate limit was reached earlier in this plan.' }); continue; }
    // re-check against the house as it is now, not as it was at preview
    const views = s.entity_ids.map((id) => home.view(id)).filter((v): v is EntityView => !!v);
    const need = views.filter((v) => v.state !== 'unavailable' && needsChange(s.service, v, s.data));
    if (!need.length) {
      runs.push({ ...base, status: 'skipped', summary: !views.length ? 'Skipped: the entity no longer exists.' : views.every((v) => v.state === 'unavailable') ? 'Skipped: unavailable now.' : `Skipped: already ${describe(views[0]!)} (changed since the preview).` });
      continue;
    }
    const verdict = verdictFor(home, { domain: s.domain, service: s.service, entities: need, data: s.data });
    if (s.gate === 'confirm' && verdict.level === 'allow') {
      // previewed as sensitive: it still does not run from a plan, even if the rules have since relaxed
      runs.push({ ...base, entities: need.map((v) => v.entity_id), status: 'not_run', summary: `Not run: "${s.label}" was shown as needing a yes. Call ${confirmWith(s, need.map((v) => v.entity_id), '').tool} for it directly.` });
      continue;
    }
    if (args.dry_run) {
      runs.push({ ...base, entities: need.map((v) => v.entity_id), status: verdict.level === 'allow' ? 'would_run' : verdict.level === 'confirm' ? 'needs_confirmation' : 'blocked', summary: verdict.level === 'allow' ? `Would run now: ${s.label}.` : verdict.level === 'confirm' ? `Would need the person's yes: ${verdict.reasons.join('; ')}.` : `Would be blocked: ${verdict.reason}.`, reasons: verdict.level === 'confirm' ? verdict.reasons : undefined });
      continue;
    }
    // No confirm and no token are ever passed: a sensitive step can only come back as needs_confirmation.
    // a script or scene does not report a lasting state change, so it gets a short settle and is not judged by one
    const started = s.domain === 'script' || s.domain === 'scene';
    const r = await executeAction(home, { tool: 'ha_plan_run', domain: s.domain, service: s.service, entities: need, data: s.data, note: `plan ${plan.id} step ${i + 1}/${chosen.length} (${s.id}): ${s.why}`.slice(0, 400), ...(started ? { settleMs: s.domain === 'script' ? 1200 : 2500 } : {}) });
    const ids = need.map((v) => v.entity_id);
    // the write path replaces the note when a device does not answer; keep the plan id findable for that write too
    if (r.status === 'done' && r.verified === false) audit({ tool: 'ha_plan_run', result: 'ok', action: 'plan.step', entities: ids, data: { plan_id: plan.id, step: s.id, write_id: r.write_id }, note: `plan ${plan.id} step ${i + 1}/${chosen.length} (${s.id}): sent as write ${r.write_id}; ${started ? 'started' : 'no state change seen'}` });
    if (r.status === 'needs_confirmation') runs.push({ ...base, entities: ids, status: 'needs_confirmation', summary: `NOT run: ${s.label} needs the person's yes (${(r.reasons ?? []).join('; ')}).`, reasons: r.reasons, confirm_token: r.confirm_token, expires_at: r.expires_at, write_id: r.write_id, confirm_with: confirmWith(s, ids, r.confirm_token ?? '') });
    else if (r.status === 'done') runs.push({ ...base, entities: ids, status: !started && r.verified === false ? 'unconfirmed' : 'done', summary: started ? `${s.domain === 'scene' ? 'Activated scene' : 'Started script'} ${list(s.names, 3)} (write ${r.write_id}; undo with ha_undo where it can be undone).` : r.summary, write_id: r.write_id });
    else if (r.status === 'rate_limited') { limited = true; runs.push({ ...base, entities: ids, status: 'rate_limited', summary: r.summary }); }
    else runs.push({ ...base, entities: ids, status: r.status === 'blocked' ? 'blocked' : 'error', summary: r.summary, write_id: r.write_id });
  }

  const ran = runs.filter((r) => r.status === 'done' || r.status === 'unconfirmed');
  const pending = runs.filter((r) => r.status === 'needs_confirmation');
  const failed = runs.filter((r) => ['blocked', 'error', 'rate_limited', 'not_run'].includes(r.status));
  const write_ids = ran.map((r) => r.write_id!).filter(Boolean);
  const allConfirmed = ran.every((r) => r.status === 'done');
  const status: RunResult['status'] = args.dry_run ? 'dry_run' : ran.length && !failed.length && !pending.length && allConfirmed ? 'done' : ran.length ? 'partial' : pending.length ? 'needs_confirmation' : failed.length ? 'failed' : 'nothing_to_do';
  if (!args.dry_run) audit({ tool: 'ha_plan_run', result: failed.length && !ran.length ? 'error' : 'ok', action: 'plan.run', entities: [], data: { plan_id: plan.id, intent: plan.intent, status, writes: write_ids, needs_confirmation: pending.map((p) => p.step), skipped: runs.filter((r) => r.status === 'skipped').map((r) => r.step) }, note: `plan ${plan.id} finished: ${status}` });
  let still: RunResult['still_on'];
  if (['bedtime', 'leaving', 'all_off'].includes(plan.intent) && !args.dry_run) {
    const after = takeSnap(home); const lamps = after.all.filter((v) => isRealLamp(v) && v.state === 'on');
    still = { lights: lamps.length, rooms: [...new Set(lamps.map((l) => after.roomOf.get(l.entity_id)?.name).filter((a): a is string => !!a))] };
  }
  return { ok: true, result: { plan_id: plan.id, intent: plan.intent, status, steps: runs, write_ids, undo: [...write_ids].reverse().map((w) => `ha_undo write_id="${w}"`), needs_confirmation: pending, still_on: still } };
}

export function runText(res: RunResult): string {
  const out: string[] = [];
  const ran = res.steps.filter((s) => s.status === 'done' || s.status === 'unconfirmed');
  if (res.status === 'dry_run') out.push(`Dry run of plan ${res.plan_id}: nothing changed and the plan is still valid.`);
  else if (res.status === 'nothing_to_do') out.push(`Plan ${res.plan_id}: nothing needed doing any more; nothing changed.`);
  else out.push(`Plan ${res.plan_id} (${res.intent}): ${ran.length} of ${plural(res.steps.length, 'step')} ran${res.needs_confirmation.length ? `, ${res.needs_confirmation.length} waiting for a yes` : ''}.`);
  for (const s of res.steps) {
    if (s.status === 'needs_confirmation' && s.confirm_with) out.push(`${s.step}. NEEDS A YES, not run: ${s.label} (${(s.reasons ?? []).join('; ')}). After the person clearly agrees: ${s.confirm_with.tool} ${JSON.stringify(s.confirm_with.args)}`);
    else out.push(`${s.step}. ${s.status === 'done' ? 'done' : s.status.replace(/_/g, ' ').toUpperCase()}: ${s.summary}`);
  }
  if (res.still_on) out.push(res.still_on.lights ? `Still on: ${plural(res.still_on.lights, 'light')}${res.still_on.rooms.length ? ` (${list(res.still_on.rooms, 4)})` : ''}.` : 'All lights are off now.');
  if (res.undo.length) out.push(`Undo the whole plan, newest first: ${res.undo.join(', then ')}.`);
  return out.join('\n');
}
