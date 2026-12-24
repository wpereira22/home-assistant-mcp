// The joined view of the house (entity + device + area + floor) and the name resolver.
// Resolution order: entity id → exact name or alias → the same words once plurals, synonyms, number words and filler are
// normalised → "<area> <kind>", "all the <kind> <where>", "… except …" → word-by-word match with typo tolerance →
// whole-string fuzzy (Fuse). It never guesses between close candidates: those come back as a short "did you mean" list.
// Everything derived from the registries (joined views, word index, Fuse index) is cached and rebuilt only when the
// registry or a name changes; per-entity views are reused until that entity's state object is replaced.
import Fuse from 'fuse.js';
import type { HaApi, HaState } from './ha/types.js';

export interface EntityView {
  entity_id: string; domain: string; name: string; state: string; attributes: Record<string, any>;
  area_id: string | null; area: string | null; floor: string | null; device_id: string | null; device: string | null;
  aliases: string[]; labels: string[]; hidden: boolean; category: string | null; last_changed: string;
}
export interface Candidate { entity_id: string; name: string; area: string | null; state: string; score: number; domain?: string }
export type Resolution =
  | { ok: true; entities: EntityView[]; how: string }
  | { ok: false; reason: 'not_found' | 'ambiguous'; query: string; candidates: Candidate[]; hint?: string };
export interface TargetSpec { entity?: string | string[]; area?: string; floor?: string; domain?: string; except?: string | string[] }
export type TargetCode = 'ambiguous_entity' | 'entity_not_found' | 'area_not_found' | 'floor_not_found' | 'invalid_target' | 'empty_target';
export type TargetResult =
  | { ok: true; entities: EntityView[]; how: string[] }
  | { ok: false; error: string; candidates?: Candidate[]; code?: TargetCode; hint?: string };

export const norm = (s: string) => String(s ?? '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/['’]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
/** Text that came from the house (a device name, a to-do item, a song title) as one plain line: no line breaks, control, zero-width or text-direction characters, cut to `max`. It can then not pose as a line of this server's own. */
export const oneLine = (s: unknown, max = 120): string => { const t = String(s ?? '').replace(/[\p{Cc}\u2028\u2029]+/gu, ' ').replace(/\p{Cf}/gu, '').replace(/ {2,}/g, ' ').trim(); return t.length > max ? t.slice(0, max - 1) + '…' : t; };
export const domainOf = (entityId: string) => entityId.slice(0, entityId.indexOf('.'));
const ENTITY_ID_RE = /^[a-z_]+\.[a-z0-9_]+$/;

// ---------- words ----------
const NUM_WORDS: Record<string, string> = { zero: '0', one: '1', two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7', eight: '8', nine: '9', ten: '10', eleven: '11', twelve: '12' };
/** Words people swap freely. Applied to names and queries alike, so "office light" finds "Office lamp". */
const SYN: Record<string, string> = {
  lamp: 'light', bulb: 'light', lighting: 'light', television: 'tv', telly: 'tv', tvs: 'tv', shade: 'blind', drape: 'curtain', shelves: 'shelf',
  outlet: 'plug', socket: 'plug', christmas: 'christmas', xmas: 'christmas', heating: 'heat', heater: 'heat', colour: 'color', grey: 'gray', cam: 'camera', loudspeaker: 'speaker',
};
const FILLER = new Set(['the', 'my', 'our', 'a', 'an', 'please', 'pls', 'thanks']);
const QUANT = new Set(['all', 'every', 'each', 'whole', 'entire', 'both']);
const SCOPE_WORDS = new Set(['in', 'on', 'at', 'inside', 'of', 'for', 'from', 'room', 'area', 'floor', 'house', 'home', 'and', 'everywhere']);
const EXCEPT_RE = /\s+(?:except(?:\s+for)?|but\s+not|apart\s+from|other\s+than|excluding|without|aside\s+from)\s+/i;

function canonTok(raw: string): string {
  if (/^\d+$/.test(raw)) return String(Number(raw)); // "001" and "1" are the same lamp number
  const direct = SYN[raw] ?? NUM_WORDS[raw]; if (direct) return direct;
  let t = raw;
  if (raw.length > 4 && raw.endsWith('ies')) t = raw.slice(0, -3) + 'y';
  else if (raw.length > 3 && raw.endsWith('s') && !/(ss|us|is)$/.test(raw)) t = raw.slice(0, -1);
  return SYN[t] ?? t;
}
/** Canonical words of a name or a query: lower case, no punctuation or filler, plurals and synonyms folded, "one" → "1". */
export function canonTokens(s: string): string[] {
  const out: string[] = [];
  for (const raw of norm(s).split(' ')) { if (!raw) continue; const t = canonTok(raw); if (!FILLER.has(t)) out.push(t); }
  return out;
}
/** Did the person say a plural ("reading lamps", "chandeliers")? Then a tie between like-named devices means all of them. */
function saidPlural(q: string): boolean {
  const raws = norm(q).split(' ').filter(Boolean);
  const isPl = (raw: string) => raw.endsWith('s') && canonTok(raw) !== raw && !NUM_WORDS[raw];
  return raws.some((r) => KINDS[canonTok(r)] !== undefined && isPl(r)) || (raws.length > 0 && isPl(raws[raws.length - 1]!));
}

/** Optimal string alignment distance, cut off at `max` (returns max + 1 when further apart). */
function editDistance(a: string, b: string, max: number): number {
  const la = a.length, lb = b.length; if (Math.abs(la - lb) > max) return max + 1;
  let prev2: number[] = [], prev = Array.from({ length: lb + 1 }, (_, j) => j);
  for (let i = 1; i <= la; i++) {
    const cur = [i]; let rowMin = i;
    for (let j = 1; j <= lb; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let v = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) v = Math.min(v, prev2[j - 2]! + 1);
      cur[j] = v; if (v < rowMin) rowMin = v;
    }
    if (rowMin > max) return max + 1;
    prev2 = prev; prev = cur;
  }
  return prev[lb]!;
}
/** How well one query word stands for one name word: 1 exact, less for a prefix or a small typo, 0 otherwise. */
function wordSim(q: string, n: string): number {
  if (q === n) return 1;
  if (/^\d+$/.test(q) || /^\d+$/.test(n)) return 0; // numbers must match exactly: "lamp 1" is never "lamp 2"
  const lq = q.length, ln = n.length;
  if (lq >= 3 && ln > lq && n.startsWith(q)) return lq / ln >= 0.5 ? 0.9 : 0.8;
  if (lq >= 4 && ln >= 4) { const max = lq >= 8 ? 2 : 1; const d = editDistance(q, n, max); if (d <= max) return d === 1 ? 0.82 : 0.7; }
  return 0;
}

// ---------- kinds ("lights", "tv", "speaker", "blinds"…) ----------
const isTvLike = (v: { domain: string; name: string; attributes?: Record<string, any> }) => v.domain === 'media_player' && (v.attributes?.device_class === 'tv' || /\b(tv|television|frame|roku|chromecast|fire stick)\b/i.test(v.name));
interface Kind { domain: string; collective?: boolean; filter?: (v: EntityView) => boolean; label: string }
const KINDS: Record<string, Kind> = {
  light: { domain: 'light', collective: true, label: 'lights' },
  switch: { domain: 'switch', label: 'switches' }, plug: { domain: 'switch', label: 'plugs' },
  fan: { domain: 'fan', label: 'fans' },
  speaker: { domain: 'media_player', filter: (v) => !isTvLike(v), label: 'speakers' },
  tv: { domain: 'media_player', filter: isTvLike, label: 'TVs' },
  thermostat: { domain: 'climate', label: 'thermostats' }, heat: { domain: 'climate', label: 'thermostats' }, climate: { domain: 'climate', label: 'thermostats' }, ac: { domain: 'climate', label: 'thermostats' },
  blind: { domain: 'cover', label: 'blinds' }, curtain: { domain: 'cover', label: 'curtains' }, cover: { domain: 'cover', label: 'covers' }, shutter: { domain: 'cover', label: 'shutters' },
  lock: { domain: 'lock', label: 'locks' }, camera: { domain: 'camera', label: 'cameras' },
  scene: { domain: 'scene', label: 'scenes' }, script: { domain: 'script', label: 'scripts' }, automation: { domain: 'automation', label: 'automations' },
  sensor: { domain: 'sensor', label: 'sensors' }, vacuum: { domain: 'vacuum', label: 'vacuums' }, timer: { domain: 'timer', label: 'timers' },
};
/** Kind words that may stand in for a domain inside a name query ("coffee maker switch", "kitchen speaker"). */
const DOMAIN_KIND_WORDS: Record<string, string[]> = {
  light: ['light'], switch: ['switch', 'plug'], fan: ['fan'], media_player: ['speaker'], climate: ['thermostat', 'heat', 'climate', 'ac'],
  cover: ['blind', 'curtain', 'cover', 'shutter'], lock: ['lock'], camera: ['camera'], scene: ['scene'], script: ['script'], automation: ['automation'],
  sensor: ['sensor'], binary_sensor: ['sensor'], vacuum: ['vacuum'], timer: ['timer'], todo: ['list', 'todo'], calendar: ['calendar'], weather: ['weather'],
};
/** "everything" means the things a person would switch off by hand, never helpers, cameras or media. */
const EVERYTHING_DOMAINS = ['light', 'switch', 'fan'];
const SECURITY_WORDS = /\b(alarm|security|siren|camera|cam|doorbell|detection|antitheft|guard|lock|intrusion|surveillance|privacy|record|recording|rtsp|reolink)\b/i;

// ---------- which of several matches is "the obvious one" ----------
const META_DOMAINS = new Set(['scene', 'script', 'automation']);
const HELPER_DOMAINS = new Set(['number', 'select', 'button', 'sensor', 'binary_sensor', 'update', 'event', 'text', 'device_tracker', 'image', 'tts', 'stt', 'conversation', 'ai_task', 'notify', 'input_button', 'zone', 'sun', 'time', 'date', 'datetime']);
const SEGMENT_RE = /_segment_?\d+$/i;
/** 0 = a device you would name, 1 = scene/script/automation, 2 = a helper domain; +3 config/diagnostic entity, +6 light-strip segment. */
function classOf(domain: string, category: string | null, entityId: string): number {
  return (HELPER_DOMAINS.has(domain) ? 2 : META_DOMAINS.has(domain) ? 1 : 0) + (category ? 3 : 0) + (SEGMENT_RE.test(entityId) ? 6 : 0);
}
const clsOf = (v: EntityView) => classOf(v.domain, v.category, v.entity_id);
const dead = (state: string) => state === 'unavailable' || state === 'unknown';

type Static = Omit<EntityView, 'state' | 'attributes' | 'last_changed'>;
interface Doc { id: string; domain: string; cls: number; surfaces: string[][]; extra: [string, number][] }
interface FuseDoc { id: string; name: string; eid: string; area: string; device: string; aliases: string[] }
interface Scored { id: string; domain: string; s: number; full: boolean; cls: number }

export class Home {
  private cacheRev = -1;
  private dirty = false;
  private byNorm = new Map<string, string[]>();   // normalized name or alias -> entity ids
  private byCanon = new Map<string, string[]>();  // canonical words of a name or alias -> entity ids
  private byObj = new Map<string, string[]>();    // canonical words of the object id ("tv_3", "reading_lamp_1") -> entity ids
  private byGlue = new Map<string, string[]>();   // name with the spaces taken out ("nightstand" for "night stand") -> entity ids
  private areaByNorm = new Map<string, string>(); // normalized or canonical area name/alias -> area_id
  private floorByNorm = new Map<string, string>();
  private static: Map<string, Static> = new Map();
  private views = new Map<string, { s: HaState; v: EntityView }>();
  private idsByDomain = new Map<string, string[]>();
  private idsByArea = new Map<string, string[]>();
  private docs: Doc[] = [];
  private vocab: string[] = [];
  private simCache = new Map<string, Map<string, number>>();
  private fuseDocs: FuseDoc[] = [];
  private fuse: Fuse<FuseDoc> | null = null;
  private areaFuse: Fuse<string> | null = null;
  /** How many times the derived indexes were rebuilt (for tests and the health tool). */
  rebuilds = 0;

  constructor(public ha: HaApi) {}

  private rebuild(): void {
    if (this.cacheRev === this.ha.registryRev && !this.dirty && this.static.size) return;
    this.cacheRev = this.ha.registryRev; this.dirty = false; this.rebuilds++;
    this.byNorm.clear(); this.byCanon.clear(); this.byObj.clear(); this.byGlue.clear(); this.areaByNorm.clear(); this.floorByNorm.clear(); this.static.clear(); this.views.clear();
    this.idsByDomain.clear(); this.idsByArea.clear(); this.simCache.clear(); this.fuse = null; this.areaFuse = null;
    const put = (m: Map<string, string[]>, k: string, id: string) => { if (!k) return; const l = m.get(k); if (!l) m.set(k, [id]); else if (!l.includes(id)) l.push(id); };
    const names = (m: Map<string, string>, id: string, list: (string | undefined)[]) => { for (const n of list) if (n) { m.set(norm(n), id); const c = canonTokens(n).join(' '); if (c && !m.has(c)) m.set(c, id); } };
    for (const a of this.ha.areas.values()) names(this.areaByNorm, a.area_id, [a.name, ...(a.aliases ?? [])]);
    for (const f of this.ha.floors.values()) names(this.floorByNorm, f.floor_id, [f.name, ...(f.aliases ?? [])]);
    const docs: Doc[] = []; const fuseDocs: FuseDoc[] = []; const vocab = new Set<string>();
    for (const s of this.ha.states.values()) {
      const reg = this.ha.entityReg.get(s.entity_id);
      const dev = reg?.device_id ? this.ha.devices.get(reg.device_id) : undefined;
      const areaId = reg?.area_id ?? dev?.area_id ?? null;
      const area = areaId ? this.ha.areas.get(areaId) : undefined;
      const floor = area?.floor_id ? this.ha.floors.get(area.floor_id) : undefined;
      const name = oneLine(reg?.name || s.attributes?.friendly_name || reg?.original_name) || s.entity_id;
      const aliases = (reg?.aliases ?? []).filter(Boolean).map((x) => oneLine(x));
      const domain = domainOf(s.entity_id);
      const view: Static = {
        entity_id: s.entity_id, domain, name,
        area_id: areaId, area: area ? oneLine(area.name) : null, floor: floor ? oneLine(floor.name) : null,
        device_id: reg?.device_id ?? null, device: dev ? oneLine(dev.name_by_user || dev.name) || null : null,
        aliases, labels: (reg?.labels ?? []).map((l) => this.ha.labels.get(l)?.name ?? l),
        hidden: !!(reg?.hidden_by || reg?.disabled_by), category: reg?.entity_category ?? null,
      };
      this.static.set(s.entity_id, view);
      put(this.idsByDomain, domain, s.entity_id); if (areaId) put(this.idsByArea, areaId, s.entity_id);
      const surfaces: string[][] = [];
      for (const n of [name, ...aliases]) {
        put(this.byNorm, norm(n), s.entity_id); put(this.byGlue, norm(n).replace(/ /g, ''), s.entity_id);
        const t = canonTokens(n); if (t.length) { put(this.byCanon, t.join(' '), s.entity_id); put(this.byGlue, t.join(''), s.entity_id); surfaces.push(t); }
      }
      const objTokens = canonTokens(s.entity_id.slice(domain.length + 1));
      if (objTokens.length) { put(this.byObj, objTokens.join(' '), s.entity_id); surfaces.push(objTokens); }
      const extra: [string, number][] = [];
      for (const t of area ? canonTokens(area.name) : []) extra.push([t, 0.9]);
      for (const t of view.device ? canonTokens(view.device) : []) extra.push([t, 0.85]);
      for (const t of DOMAIN_KIND_WORDS[domain] ?? []) extra.push([t, 0.9]);
      if (isTvLike({ domain, name, attributes: s.attributes })) extra.push(['tv', 0.9]);
      for (const sf of surfaces) for (const t of sf) vocab.add(t);
      for (const [t] of extra) vocab.add(t);
      docs.push({ id: s.entity_id, domain, cls: classOf(domain, view.category, s.entity_id), surfaces, extra });
      fuseDocs.push({ id: s.entity_id, name, eid: s.entity_id.replace(/[._]/g, ' '), area: view.area ?? '', device: view.device ?? '', aliases });
    }
    this.docs = docs; this.fuseDocs = fuseDocs; this.vocab = [...vocab];
  }
  /** Built on first use: only queries that no word-level match explains reach the whole-string fuzzy index. */
  private getFuse(): Fuse<FuseDoc> {
    return this.fuse ??= new Fuse(this.fuseDocs, {
      includeScore: true, threshold: 0.38, ignoreLocation: true, minMatchCharLength: 2,
      keys: [{ name: 'name', weight: 0.5 }, { name: 'aliases', weight: 0.25 }, { name: 'eid', weight: 0.15 }, { name: 'area', weight: 0.07 }, { name: 'device', weight: 0.03 }],
    });
  }

  /** The joined view of one entity. The object is shared and reused until the entity changes: treat it as read-only. */
  view(entityId: string): EntityView | null {
    this.rebuild();
    const s = this.ha.states.get(entityId); if (!s) return null;
    const hit = this.views.get(entityId);
    if (hit && hit.s === s) return hit.v;
    let st = this.static.get(entityId);
    if (!st) { this.dirty = true; this.rebuild(); st = this.static.get(entityId); if (!st) return null; }
    // a rename that arrives as a state attribute (no registry event) must refresh the name indexes too
    const reg = this.ha.entityReg.get(entityId);
    const fresh = oneLine(reg?.name || s.attributes?.friendly_name || reg?.original_name) || entityId;
    if (fresh !== st.name) { st = { ...st, name: fresh }; this.static.set(entityId, st); this.dirty = true; }
    const v: EntityView = { ...st, state: s.state, attributes: s.attributes ?? {}, last_changed: s.last_changed };
    this.views.set(entityId, { s, v });
    return v;
  }
  all(filter?: { domain?: string; area_id?: string; includeHidden?: boolean }): EntityView[] {
    this.rebuild();
    const ids = filter?.area_id ? this.idsByArea.get(filter.area_id) ?? [] : filter?.domain ? this.idsByDomain.get(filter.domain) ?? [] : [...this.static.keys()];
    const out: EntityView[] = [];
    for (const id of ids) {
      const v = this.view(id); if (!v) continue;
      if (filter?.domain && v.domain !== filter.domain) continue;
      if (filter?.area_id && v.area_id !== filter.area_id) continue;
      if (!filter?.includeHidden && v.hidden) continue;
      out.push(v);
    }
    return out;
  }
  /** Visible entities that belong to no area (directly or through their device). */
  unassigned(domain?: string): EntityView[] { return this.all({ domain }).filter((v) => !v.area_id); }

  findArea(q: string): { area_id: string; name: string } | null {
    this.rebuild();
    const k = norm(q); if (!k) return null;
    const direct = this.ha.areas.get(q) ?? this.ha.areas.get(k.replace(/ /g, '_'));
    if (direct) return { area_id: direct.area_id, name: direct.name };
    const id = this.areaByNorm.get(k) ?? this.areaByNorm.get(canonTokens(q).join(' '));
    if (id) return { area_id: id, name: this.ha.areas.get(id)!.name };
    this.areaFuse ??= new Fuse([...this.areaByNorm.keys()], { includeScore: true, threshold: 0.3 });
    const f = this.areaFuse.search(k)[0];
    if (f && (f.score ?? 1) <= 0.3) { const aid = this.areaByNorm.get(f.item)!; return { area_id: aid, name: this.ha.areas.get(aid)!.name }; }
    return null;
  }
  private exactArea(tokens: string[]): string | null { return tokens.length ? this.areaByNorm.get(tokens.join(' ')) ?? null : null; }
  findFloor(q: string): { floor_id: string; name: string } | null {
    this.rebuild();
    let k = norm(q);
    let id = this.floorByNorm.get(k) ?? this.floorByNorm.get(canonTokens(q).join(' ')) ?? (this.ha.floors.has(q) ? q : undefined);
    if (!id) {
      if (k === 'downstair' || k === 'upstair') k += 's'; // the plural folding takes the s off
      // "downstairs" / "upstairs" / "basement" by level when no floor carries that name
      const floors = [...this.ha.floors.values()].filter((f) => typeof f.level === 'number');
      const want = /^(downstairs?|ground floor|main floor|first floor)$/.test(k) ? floors.filter((f) => f.level === 0) : /^(upstairs?|second floor|top floor)$/.test(k) ? floors.filter((f) => f.level! > 0) : /^(basement|cellar)$/.test(k) ? floors.filter((f) => f.level! < 0) : [];
      if (want.length === 1) id = want[0]!.floor_id;
    }
    return id ? { floor_id: id, name: this.ha.floors.get(id)!.name } : null;
  }

  // ---------- scoring ----------
  private simsFor(q: string): Map<string, number> {
    let m = this.simCache.get(q); if (m) return m;
    m = new Map();
    for (const t of this.vocab) { const s = wordSim(q, t); if (s > 0) m.set(t, s); }
    if (this.simCache.size > 3000) this.simCache.clear();
    this.simCache.set(q, m);
    return m;
  }
  /**
   * Word-by-word match of a query against every entity name, alias and object id. `full` means every query word found a
   * home (in the name, or as the entity's area, device or kind); only full matches can win without a second opinion.
   */
  private scoreAll(tokens: string[], pass: (id: string, domain: string) => boolean): Scored[] {
    const sims = tokens.map((t) => this.simsFor(t)); const n = tokens.length; const out: Scored[] = [];
    if (!n) return out;
    for (const d of this.docs) {
      if (!pass(d.id, d.domain)) continue;
      const ex = new Array<number>(n).fill(0);
      for (const [tok, w] of d.extra) for (let i = 0; i < n; i++) { const s = (sims[i]!.get(tok) ?? 0) * w; if (s > ex[i]!) ex[i] = s; }
      let best = 0, bestFull = false;
      for (let si = 0; si < d.surfaces.length; si++) {
        const sf = d.surfaces[si]!; let total = 0, named = 0, full = true; const used = new Set<number>();
        for (let i = 0; i < n; i++) {
          let b = 0, bj = -1;
          for (let j = 0; j < sf.length; j++) { const s = sims[i]!.get(sf[j]!) ?? 0; if (s > b) { b = s; bj = j; } }
          if (b > 0 && b >= ex[i]!) { used.add(bj); named++; } else b = ex[i]!;
          if (b < 0.6) full = false;
          total += b;
        }
        if (!named) continue; // only the area/kind matched: that is an area phrase, not this entity's name
        let s = (total / n) * (0.7 + 0.3 * (used.size / sf.length));
        if (si === d.surfaces.length - 1 && d.surfaces.length > 1) s *= 0.97; // the object id counts a little less than a given name
        if (s > best || (s === best && full && !bestFull)) { best = s; bestFull = full; }
      }
      if (best >= 0.35) out.push({ id: d.id, domain: d.domain, s: best, full: bestFull, cls: d.cls });
    }
    return out.sort((a, b) => b.s - a.s || a.cls - b.cls);
  }
  private cand(v: EntityView, score = 0): Candidate { return { entity_id: v.entity_id, name: v.name, area: v.area, state: v.state, score: Math.round(score * 1000) / 1000, domain: v.domain }; }
  /** A short, useful "did you mean": real devices before scenes and helpers, reachable before offline, never strip segments beside their strip, at most `max`. */
  private shortlist(views: EntityView[], scores?: Map<string, number>, max = 5): Candidate[] {
    if (!views.length) return [];
    const bestCls = Math.min(...views.map(clsOf));
    const top = views.filter((v) => clsOf(v) === bestCls);
    let keep = top.length >= 2 ? top : views.filter((v) => clsOf(v) <= bestCls + 1);
    keep = [...keep.filter((v) => !dead(v.state)), ...keep.filter((v) => dead(v.state))];
    return keep.slice(0, max).map((v) => this.cand(v, scores?.get(v.entity_id) ?? 0));
  }
  /**
   * Several entities answer to the same words. Take the caller's domain order first, then the obvious device over
   * scenes/automations, helpers and config entities, then the only one that is actually reachable. Anything else is a tie.
   */
  private pick(views: EntityView[], domains?: string[]): { one: EntityView | null; pool: EntityView[] } {
    if (views.length <= 1) return { one: views[0] ?? null, pool: views };
    let pool = views;
    if (domains?.length) for (const d of domains) { const one = pool.filter((v) => v.domain === d); if (one.length) { pool = one; break; } }
    if (pool.length > 1) { const bestCls = Math.min(...pool.map(clsOf)); pool = pool.filter((v) => clsOf(v) === bestCls); }
    if (pool.length > 1) { const alive = pool.filter((v) => !dead(v.state)); if (alive.length === 1) pool = alive; }
    return { one: pool.length === 1 ? pool[0]! : null, pool };
  }

  // ---------- phrases: "<area> <kind>", "all the <kind> <where>", "everything in <area>" ----------
  /** Lamps of an area for a "<area> lights" phrase: the room group when it covers every lamp, otherwise the lamps themselves. */
  private areaLights(areaIds: string[], areaNames: string[]): { entities: EntityView[]; how: string } {
    const lamps: EntityView[] = []; for (const a of areaIds) for (const v of this.all({ domain: 'light', area_id: a })) if (isLamp(v)) lamps.push(v);
    if (areaIds.length === 1) {
      // a light entity named after the area (a Hue room, a light group) stands for the whole room
      const named = (this.byNorm.get(norm(areaNames[0]!)) ?? []).map((id) => this.view(id)).filter((v): v is EntityView => !!v && v.domain === 'light' && !v.hidden);
      const covers = named.filter((g) => { const m = g.attributes?.entity_id; return !Array.isArray(m) || lamps.every((l) => m.includes(l.entity_id)); });
      if (named.length === 1 && covers.length === 1 && (!dead(named[0]!.state) || !lamps.length)) return { entities: named, how: 'area group' };
    }
    return { entities: lamps, how: `area ${areaNames.join(' + ')}` };
  }
  private phrase(q: string, tokens: string[], allow: (v: EntityView | null) => v is EntityView, domains: string[] | undefined, fuzzyArea: boolean): Resolution | null {
    let quant = false, everything = false; const kinds: string[] = []; const rest: string[] = [];
    for (const t of tokens) {
      if (QUANT.has(t)) quant = true;
      else if (t === 'everything' || t === 'anything') { everything = true; quant = true; }
      else if (KINDS[t]) { if (!kinds.includes(t)) kinds.push(t); }
      else rest.push(t);
    }
    if ((!kinds.length && !everything) || kinds.length > 1 || (everything && kinds.length)) return null;
    const scope = rest.filter((t) => !SCOPE_WORDS.has(t));
    // where: one or more areas ("kitchen and office"), a floor, or the whole house
    let areaIds: string[] = [], where = '';
    const lookArea = (toks: string[]): string | null => this.exactArea(toks) ?? this.exactArea([...toks, 'room']) ?? (fuzzyArea && toks.length ? this.findArea(toks.join(' '))?.area_id ?? null : null);
    if (scope.length) {
      const whole = lookArea(scope);
      const parts = rest.join(' ').split(/\band\b/).map((p) => p.split(' ').filter((t) => t && !SCOPE_WORDS.has(t))).filter((p) => p.length);
      const found = parts.map((p) => lookArea(p));
      if (whole) areaIds = [whole];
      else if (found.length > 1 && found.every(Boolean)) areaIds = [...new Set(found as string[])];
      else {
        const f = this.findFloor(scope.join(' '));
        if (!f) return null; // the leftover words are not a place: this is a name, not an area phrase
        areaIds = [...this.ha.areas.values()].filter((a) => a.floor_id === f.floor_id).map((a) => a.area_id); where = f.name;
      }
    } else if (!quant && !rest.some((t) => t === 'house' || t === 'home' || t === 'everywhere')) {
      // a bare kind word ("thermostat", "tv"): fine when the house has exactly one, otherwise ask which
      if (rest.length || everything) return null;
      const k = KINDS[kinds[0]!]!;
      if (domains?.length && !domains.includes(k.domain)) return null;
      const m = this.all({ domain: k.domain }).filter((v) => !v.category && allow(v) && (k.domain === 'light' ? isLamp(v) : !k.filter || k.filter(v)));
      if (!m.length) return null;
      if (m.length === 1) return { ok: true, entities: m, how: `the only ${k.label.replace(/s$/, '')}` };
      return { ok: false, reason: 'ambiguous', query: q, candidates: m.length <= 8 ? this.shortlist(m, undefined, 8) : [], hint: `"${q}" does not say which of the ${m.length} ${k.label}. Name one, or say "<area> ${k.label}" or "all ${k.label}".` };
    }
    const areaNames = areaIds.map((a) => this.ha.areas.get(a)!.name); where ||= areaNames.join(' + ');
    const inScope = (v: EntityView) => !scope.length || (v.area_id !== null && areaIds.includes(v.area_id));
    if (everything) {
      const doms = EVERYTHING_DOMAINS.filter((d) => !domains?.length || domains.includes(d));
      const ents: EntityView[] = [];
      for (const d of doms) for (const v of this.all({ domain: d })) {
        if (!inScope(v) || v.category || !allow(v) || dead(v.state)) continue;
        if (d === 'light' ? !isLamp(v) : SECURITY_WORDS.test(`${v.name} ${v.entity_id.replace(/[._]/g, ' ')}`)) continue;
        ents.push(v);
      }
      return ents.length ? { ok: true, entities: ents, how: `everything ${where ? 'in ' + where : 'in the house'}` } : null;
    }
    const kw = kinds[0]!, k = KINDS[kw]!;
    if (domains?.length && !domains.includes(k.domain)) return null;
    if (k.domain === 'light') {
      const r = scope.length ? this.areaLights(areaIds, areaNames) : { entities: this.all({ domain: 'light' }).filter(isLamp), how: 'all lights' };
      const ents = r.entities.filter(allow);
      return ents.length ? { ok: true, entities: ents, how: r.how } : null;
    }
    const members = this.all({ domain: k.domain }).filter((v) => inScope(v) && !v.category && allow(v) && (!k.filter || k.filter(v)));
    if (!members.length) return null;
    if (members.length === 1 || quant || saidPlural(q)) return { ok: true, entities: members, how: `${k.label} ${where ? 'in ' + where : 'in the house'}` };
    const p = this.pick(members);
    if (p.one) return { ok: true, entities: [p.one], how: `${kw} in ${where}` };
    return { ok: false, reason: 'ambiguous', query: q, candidates: this.shortlist(p.pool), hint: `${p.pool.length} ${k.label} match${where ? ` in ${where}` : ''}: pick one entity_id, or say "all ${k.label}${where ? ' in ' + where : ''}".` };
  }

  /** Free-text search for the search tool: ranked (0 is best), never throws. */
  search(q: string, opts: { domain?: string; area_id?: string; limit?: number; includeHidden?: boolean; noArea?: boolean } = {}): Candidate[] {
    this.rebuild();
    const limit = opts.limit ?? 20;
    const pass = (v: EntityView | null): v is EntityView => !!v && (!opts.domain || v.domain === opts.domain) && (!opts.area_id || v.area_id === opts.area_id) && (!opts.noArea || !v.area_id) && (opts.includeHidden || !v.hidden);
    const seen = new Set<string>(); const out: Candidate[] = [];
    const push = (id: string, score: number) => { if (seen.has(id) || out.length >= limit) return; const v = this.view(id); if (!pass(v)) return; seen.add(id); out.push(this.cand(v, score)); };
    const k = norm(q);
    if (!k) {
      const list = this.all({ domain: opts.domain, area_id: opts.area_id, includeHidden: opts.includeHidden }).filter(pass);
      for (const v of list.sort((a, b) => clsOf(a) - clsOf(b))) { push(v.entity_id, 0); if (out.length >= limit) break; }
      return out;
    }
    if (ENTITY_ID_RE.test(q.trim()) && this.ha.states.has(q.trim())) push(q.trim(), 0);
    for (const id of this.byNorm.get(k) ?? []) push(id, 0);
    const tokens = canonTokens(q);
    for (const id of this.byCanon.get(tokens.join(' ')) ?? []) push(id, 0.02);
    // "<area> <kind>" such as "kitchen lights": the members, and the lamps behind a room group
    const ph = this.phrase(q, tokens, (v): v is EntityView => !!v && pass(v), opts.domain ? [opts.domain] : undefined, true);
    if (ph?.ok) {
      for (const v of ph.entities) push(v.entity_id, 0.05);
      if (ph.how === 'area group') { const a = this.findArea(ph.entities[0]!.name); if (a) for (const v of this.all({ domain: 'light', area_id: a.area_id })) if (isLamp(v)) push(v.entity_id, 0.06); }
    }
    const rank = (s: Scored) => s.s - (s.full ? 0 : 0.25) - s.cls * 0.03;
    const scored = this.scoreAll(tokens.filter((t) => !QUANT.has(t)), (_id, d) => !opts.domain || d === opts.domain).sort((a, b) => rank(b) - rank(a));
    // once something matches every word, half-matches are noise ("reading lamp" should not drag in every other lamp)
    let whole = out.length > 0;
    for (const s of scored) { if (out.length >= limit || (s.s < 0.5 && out.length >= 3) || (whole && !s.full)) break; whole ||= s.full; push(s.id, Math.min(0.99, Math.max(0.03, 1 - rank(s)))); }
    if (!whole && out.length < Math.min(limit, 5)) for (const r of this.getFuse().search(q, { limit: limit * 2 })) push(r.item.id, Math.max(0.3, r.score ?? 1));
    return out;
  }

  /**
   * Resolve ONE reference (entity id, friendly name, alias, "<area> <kind>", "all the lights downstairs",
   * "everything except the bedroom") to entities for an action. Never guesses between close matches: ambiguous
   * references come back with a short candidate list.
   */
  resolveOne(ref: string, opts: { domains?: string[]; area_id?: string } = {}): Resolution {
    this.rebuild();
    let q = ref.trim();
    let domains = opts.domains;
    if (ENTITY_ID_RE.test(q)) {
      const v = this.view(q);
      if (v) return { ok: true, entities: [v], how: 'entity_id' };
    }
    // "light.reading_lamp" that is not an id: keep the domain as a filter and resolve the rest as words
    const dm = /^([a-z_]+)\.(.+)$/.exec(q);
    if (dm && this.idsByDomain.has(dm[1]!) && (!domains?.length || domains.includes(dm[1]!))) { domains = [dm[1]!]; q = dm[2]!; }
    const allow = (v: EntityView | null): v is EntityView => !!v && !v.hidden && (!domains?.length || domains.includes(v.domain)) && (!opts.area_id || v.area_id === opts.area_id);
    const views = (ids: string[] | undefined) => (ids ?? []).map((id) => this.view(id)).filter(allow);

    // "… except …": resolve the head, then take the exclusions out (an unclear exclusion removes every close match)
    const cut = q.search(EXCEPT_RE);
    if (cut > 0) {
      const head = q.slice(0, cut), tail = q.slice(cut).replace(EXCEPT_RE, '');
      const base = this.resolveOne(head, { domains, area_id: opts.area_id });
      if (!base.ok) return { ...base, query: ref };
      const ex = this.exclusions(tail.split(/\s*(?:,|\band\b|\bor\b)\s*/i).filter(Boolean), base.entities.map((v) => v.domain));
      if (!ex.ok) return { ok: false, reason: 'not_found', query: ref, candidates: [], hint: ex.error };
      const left = base.entities.filter((v) => !ex.ids.has(v.entity_id) && !(v.area_id && ex.areas.has(v.area_id)));
      if (!left.length) return { ok: false, reason: 'not_found', query: ref, candidates: [], hint: `Nothing is left of "${head.trim()}" after the exclusion.` };
      return { ok: true, entities: left, how: `${base.how} except ${tail.trim()}` };
    }

    const k = norm(q);
    const tokens = canonTokens(q);
    const kindTok = tokens.find((t) => KINDS[t]); const kindDom = kindTok ? KINDS[kindTok]!.domain : null;
    const plural = tokens.some((t) => QUANT.has(t)) || saidPlural(q);
    // "<area> lights" is tried before a name only when the name match is not that kind of thing ("Living Room Light"
    // the camera switch), or the person said a plural ("office lights" is the room, "office light" the lamp)
    let ph: Resolution | null | undefined;
    const phrase = () => (ph === undefined ? (ph = this.phrase(ref, tokens, allow, domains, false)) : ph);
    const exact = views(this.byNorm.get(k));
    if (exact.length) {
      if (kindDom && !exact.some((v) => v.domain === kindDom) && phrase()?.ok) return ph!;
      const p = this.pick(exact, domains);
      if (p.one) return { ok: true, entities: [p.one], how: 'name' };
      return { ok: false, reason: 'ambiguous', query: ref, candidates: this.shortlist(p.pool, undefined, 8), hint: this.areaByNorm.has(k) && p.pool.some((v) => v.domain === 'light') ? `For every lamp in the room say "${q} lights".` : undefined };
    }
    if (!tokens.length) return { ok: false, reason: 'not_found', query: ref, candidates: [] };
    const canon = views(this.byCanon.get(tokens.join(' ')));
    if (canon.length) {
      if (kindDom && (plural || !canon.some((v) => v.domain === kindDom)) && phrase()?.ok) return ph!;
      const p = this.pick(canon, domains);
      if (p.one) return { ok: true, entities: [p.one], how: 'name' };
      return { ok: false, reason: 'ambiguous', query: ref, candidates: this.shortlist(p.pool, undefined, 8) };
    }
    if (phrase()) return ph!;
    // the same letters with the spaces elsewhere ("night stand" for Nightstand), then the object id ("tv_3", "play 5")
    for (const ids of [this.byGlue.get(k.replace(/ /g, '')), this.byGlue.get(tokens.join('')), this.byObj.get(tokens.join(' '))]) {
      const p = this.pick(views(ids), domains);
      if (p.one) return { ok: true, entities: [p.one], how: 'name' };
      if (p.pool.length) return { ok: false, reason: 'ambiguous', query: ref, candidates: this.shortlist(p.pool, undefined, 8) };
    }

    // word-by-word, typo tolerant
    const words = tokens.filter((t) => !QUANT.has(t));
    const passes = (id: string, d: string) => (!domains?.length || domains.includes(d)) && allow(this.view(id));
    let scored = this.scoreAll(words, passes);
    // "night stand" for Nightstand: when no name holds every word, try the query with two neighbouring words joined
    if (!scored.some((s) => s.full)) for (let i = 0; i + 1 < words.length; i++) {
      const alt = this.scoreAll([...words.slice(0, i), words[i]! + words[i + 1]!, ...words.slice(i + 2)], passes);
      if (alt.some((s) => s.full)) { scored = alt; break; }
    }
    // "garden lights" means the light of that name before its power switch
    if (kindDom) { for (const s of scored) if (s.domain !== kindDom) s.s *= 0.93; scored.sort((a, b) => b.s - a.s || a.cls - b.cls); }
    const full = scored.filter((s) => s.full);
    if (full.length) {
      const top = full[0]!;
      const near = full.filter((s) => top.s - s.s < 0.1);
      // devices outrank scenes/automations, helpers and config entities that merely share the words
      const bestCls = Math.min(...near.map((s) => s.cls));
      const lead = near.filter((s) => s.cls === bestCls);
      const leadViews = lead.map((s) => this.view(s.id)!);
      if (lead.length === 1 && lead[0]!.s >= 0.6 && (lead[0]!.s >= 0.75 || near.length === 1)) return { ok: true, entities: leadViews, how: lead[0]!.s >= 0.99 ? 'name' : 'fuzzy' };
      if (lead.length > 1 && new Set(leadViews.map((v) => norm(v.name))).size === 1) { const p = this.pick(leadViews, domains); if (p.one) return { ok: true, entities: [p.one], how: 'name' }; }
      // "reading lamps", "both chandeliers": a plural that ties between like-named devices means all of them
      const tied = lead.filter((s) => lead[0]!.s - s.s < 0.03);
      if (plural && tied.length > 1 && tied.length <= 12 && tied[0]!.s >= 0.75) return { ok: true, entities: tied.map((s) => this.view(s.id)!), how: 'plural name' };
      const close = near.filter((s) => top.s - s.s < 0.07);
      return { ok: false, reason: 'ambiguous', query: ref, candidates: this.shortlist((close.length >= 2 ? close : near).map((s) => this.view(s.id)!), new Map(near.map((s) => [s.id, 1 - s.s]))) };
    }
    const fz = ph === null ? this.phrase(ref, tokens, allow, domains, true) : null;
    if (fz) return fz;

    // whole-string fuzzy: glued or badly mangled words
    const hits = this.getFuse().search(q, { limit: 40 }).filter((r) => allow(this.view(r.item.id)));
    const best = hits[0], second = hits[1];
    if (best) {
      const s1 = best.score ?? 1, s2 = second?.score ?? 1;
      // one clear winner: the only hit under the threshold, or a strong hit well ahead of the runner-up
      if ((!second && s1 <= 0.38) || (second && s1 <= 0.3 && s2 - s1 >= 0.12)) return { ok: true, entities: [this.view(best.item.id)!], how: 'fuzzy' };
    }
    // nothing convincing: offer the nearest few rather than an empty hand
    const partial = scored.filter((s) => s.s >= 0.45).slice(0, 12).map((s) => this.view(s.id)!);
    const near = [...new Map([...hits.slice(0, 6).map((r) => this.view(r.item.id)!), ...partial].map((v) => [v.entity_id, v])).values()];
    if (best && (best.score ?? 1) <= 0.38) return { ok: false, reason: 'ambiguous', query: ref, candidates: this.shortlist(near) };
    return { ok: false, reason: 'not_found', query: ref, candidates: this.shortlist(near, undefined, 3) };
  }

  private exclusions(parts: string[], domains: string[]): { ok: true; ids: Set<string>; areas: Set<string> } | { ok: false; error: string } {
    const ids = new Set<string>(), areas = new Set<string>(); const doms = [...new Set(domains)];
    for (const raw of parts) {
      const p = raw.trim(); if (!p) continue;
      const toks = canonTokens(p).filter((t) => !SCOPE_WORDS.has(t) || t === 'room');
      const area = this.exactArea(toks) ?? this.exactArea(toks.filter((t) => !KINDS[t])) ?? this.exactArea([...toks.filter((t) => !KINDS[t] && t !== 'room'), 'room']);
      if (area) { areas.add(area); continue; }
      const f = this.findFloor(toks.join(' '));
      if (f) { for (const a of this.ha.areas.values()) if (a.floor_id === f.floor_id) areas.add(a.area_id); continue; }
      const r = this.resolveOne(p, { domains: doms });
      if (r.ok) for (const v of r.entities) ids.add(v.entity_id);
      else if (r.candidates.length) for (const c of r.candidates) ids.add(c.entity_id);
      else return { ok: false, error: `Nothing matches the exclusion "${p}". Use an area name or an entity name there.` };
    }
    return { ok: true, ids, areas };
  }

  /** Resolve a target spec (names/ids and/or area/floor + domain, minus `except`) to a de-duplicated entity list. */
  resolveTarget(t: TargetSpec, opts: { domains?: string[] } = {}): TargetResult {
    this.rebuild();
    const refs = t.entity === undefined ? [] : Array.isArray(t.entity) ? t.entity : [t.entity];
    const domains = t.domain ? [t.domain] : opts.domains;
    const areaList = () => [...this.ha.areas.values()].map((x) => x.name).sort().join(', ');
    let areaId: string | undefined;
    if (t.area) { const a = this.findArea(t.area); if (!a) return { ok: false, code: 'area_not_found', error: `No area matches "${t.area}". Areas: ${areaList()}.`, hint: 'Use one of the listed area names (ha_list_areas shows what each holds).' }; areaId = a.area_id; }
    const out = new Map<string, EntityView>(); const how: string[] = [];
    if (!refs.length) {
      if (!areaId && !t.floor) return { ok: false, code: 'invalid_target', error: 'No target given. Pass "entity" (an id, or a name such as "kitchen lights") or "area" with "domain".' };
      if (!t.domain) return { ok: false, code: 'invalid_target', error: 'An area or floor target also needs "domain" (for example "light"). Or say it in words: entity "kitchen lights".' };
      let areaIds: string[] = areaId ? [areaId] : [];
      if (t.floor) {
        const f = this.findFloor(t.floor);
        if (!f) return { ok: false, code: 'floor_not_found', error: `No floor matches "${t.floor}". Floors: ${[...this.ha.floors.values()].map((x) => x.name).join(', ') || 'none are defined in Home Assistant'}. Target areas instead.` };
        areaIds = [...this.ha.areas.values()].filter((a) => a.floor_id === f.floor_id && (!areaId || a.area_id === areaId)).map((a) => a.area_id);
      }
      for (const aid of areaIds) for (const v of this.all({ domain: t.domain, area_id: aid })) if (!v.category) out.set(v.entity_id, v);
      // a strip's segments ride along with the strip, and a group whose members are all here would act twice
      for (const v of [...out.values()]) {
        if (v.domain !== 'light') continue;
        const parent = SEGMENT_RE.test(v.entity_id) ? v.entity_id.replace(SEGMENT_RE, '') : null;
        if (parent && out.has(parent)) { out.delete(v.entity_id); continue; }
        const m = v.attributes?.entity_id; if (Array.isArray(m) && m.length && m.every((id: string) => out.has(id))) out.delete(v.entity_id);
      }
      if (!out.size) return { ok: false, code: 'empty_target', error: `No ${t.domain} entities in ${t.area ? `area "${t.area}"` : `floor "${t.floor}"`}. ha_overview with that area lists what is there.` };
      how.push('area');
    }
    for (const ref of refs) {
      const r = this.resolveOne(String(ref), { domains, area_id: areaId });
      if (!r.ok) {
        const list = r.candidates.map((c) => `${c.entity_id} (${c.name}${c.area ? ', ' + c.area : ''}, ${c.state})`).join('; ');
        if (r.reason === 'ambiguous') return { ok: false, code: 'ambiguous_entity', candidates: r.candidates, hint: r.hint, error: r.candidates.length ? `"${ref}" matches several entities, so nothing was done. Repeat the call with one entity_id: ${list}.${r.hint ? ' ' + r.hint : ''}` : r.hint ?? `"${ref}" is not specific enough.` };
        return { ok: false, code: 'entity_not_found', candidates: r.candidates, hint: r.hint, error: `Nothing matches "${ref}"${domains?.length ? ` among ${domains.slice(0, 6).join('/')}${domains.length > 6 ? '/…' : ''} entities` : ''}.${r.hint ? ' ' + r.hint : ''}${r.candidates.length ? ` Closest: ${list}.` : ''} Next: ha_search with one or two key words.` };
      }
      for (const v of r.entities) out.set(v.entity_id, v);
      how.push(r.how);
    }
    const exParts = t.except === undefined ? [] : (Array.isArray(t.except) ? t.except : [t.except]).flatMap((x) => String(x).split(/\s*(?:,|\band\b)\s*/i)).filter(Boolean);
    if (exParts.length) {
      const ex = this.exclusions(exParts, [...out.values()].map((v) => v.domain));
      if (!ex.ok) return { ok: false, code: 'entity_not_found', error: ex.error };
      for (const v of [...out.values()]) if (ex.ids.has(v.entity_id) || (v.area_id && ex.areas.has(v.area_id))) out.delete(v.entity_id);
      if (!out.size) return { ok: false, code: 'empty_target', error: 'Nothing is left after "except": the exclusion covers every target.' };
      how.push(`except ${exParts.join(', ')}`);
    }
    return { ok: true, entities: [...out.values()], how };
  }
}

/** Compact human description of a state, by domain. */
export function describe(v: { domain: string; state: string; attributes: Record<string, any> }): string {
  const a = v.attributes ?? {}; const s = oneLine(v.state, 255);
  switch (v.domain) {
    case 'light': {
      if (s !== 'on') return s;
      const parts = ['on'];
      if (typeof a.brightness === 'number') parts.push(`${Math.round((a.brightness / 255) * 100)}%`);
      if (a.color_mode === 'color_temp' && a.color_temp_kelvin) parts.push(`${a.color_temp_kelvin}K`);
      else if (Array.isArray(a.rgb_color) && a.color_mode && a.color_mode !== 'color_temp' && a.color_mode !== 'brightness' && a.color_mode !== 'onoff') parts.push(`rgb(${a.rgb_color.join(',')})`);
      return parts.join(' ');
    }
    case 'climate': {
      const parts = [s];
      if (a.hvac_action && a.hvac_action !== s) parts.push(`(${a.hvac_action})`);
      if (a.temperature != null) parts.push(`set ${a.temperature}°`);
      else if (a.target_temp_low != null) parts.push(`set ${a.target_temp_low}–${a.target_temp_high}°`);
      if (a.current_temperature != null) parts.push(`now ${a.current_temperature}°`);
      if (a.preset_mode && a.preset_mode !== 'none') parts.push(a.preset_mode);
      return parts.join(' ');
    }
    case 'media_player': {
      const parts = [s];
      if (a.media_title) parts.push(`"${oneLine(a.media_title, 60)}"${a.media_artist ? ' – ' + oneLine(a.media_artist, 40) : ''}`);
      if (a.source) parts.push(`src ${a.source}`);
      if (typeof a.volume_level === 'number') parts.push(`vol ${Math.round(a.volume_level * 100)}%${a.is_volume_muted ? ' muted' : ''}`);
      return parts.join(' ');
    }
    case 'cover': return a.current_position != null ? `${s} ${a.current_position}%` : s;
    case 'fan': return s === 'on' && a.percentage != null ? `on ${a.percentage}%` : s;
    case 'sensor': case 'number': case 'input_number': return a.unit_of_measurement ? `${s} ${a.unit_of_measurement}` : s;
    case 'weather': return a.temperature != null ? `${s} ${a.temperature}${a.temperature_unit ?? '°'}` : s;
    case 'humidifier': return s === 'on' && a.humidity != null ? `on target ${a.humidity}%${a.current_humidity != null ? ` now ${a.current_humidity}%` : ''}` : s;
    case 'water_heater': return a.temperature != null ? `${s} set ${a.temperature}°${a.current_temperature != null ? ` now ${a.current_temperature}°` : ''}` : s;
    case 'vacuum': return a.battery_level != null ? `${s} battery ${a.battery_level}%` : s;
    case 'timer': return s === 'active' && a.finishes_at ? `active until ${a.finishes_at}` : s === 'paused' && a.remaining ? `paused ${a.remaining} left` : s;
    case 'todo': return /^\d+$/.test(s) ? `${s} open` : s;
    case 'update': return s === 'on' ? `update available${a.installed_version && a.latest_version ? ` ${a.installed_version} → ${a.latest_version}` : ''}` : s === 'off' ? 'up to date' : s;
    case 'calendar': return s === 'on' ? `event now${a.message ? `: ${oneLine(a.message, 60)}` : ''}` : s === 'off' && a.message ? `next: ${oneLine(a.message, 60)}` : s;
    default: return s;
  }
}
const BINARY: Record<string, [string, string]> = {
  door: ['open', 'closed'], window: ['open', 'closed'], opening: ['open', 'closed'], garage_door: ['open', 'closed'], motion: ['motion', 'clear'], occupancy: ['occupied', 'clear'], presence: ['present', 'away'],
  moisture: ['wet', 'dry'], smoke: ['smoke', 'clear'], gas: ['gas', 'clear'], carbon_monoxide: ['CO detected', 'clear'], problem: ['problem', 'ok'], safety: ['unsafe', 'safe'], tamper: ['tampered', 'ok'],
  connectivity: ['connected', 'disconnected'], battery: ['low', 'ok'], battery_charging: ['charging', 'not charging'], plug: ['plugged in', 'unplugged'], power: ['power', 'no power'], lock: ['unlocked', 'locked'],
  running: ['running', 'idle'], update: ['update available', 'up to date'], light: ['light', 'dark'], sound: ['sound', 'quiet'], vibration: ['vibration', 'still'], heat: ['hot', 'normal'], cold: ['cold', 'normal'],
};
/** One or two plain words for a state chip (binary sensors by device class, people home/away, automations enabled/disabled…). */
export function stateLabel(v: { domain: string; state: string; attributes: Record<string, any> }): string {
  const s = v.state;
  if (s === 'unavailable') return 'offline';
  if (s === 'unknown') return v.domain === 'scene' || v.domain === 'button' || v.domain === 'input_button' || v.domain === 'event' ? 'ready' : 'unknown';
  if (v.domain === 'binary_sensor') { const p = BINARY[String(v.attributes?.device_class ?? '')]; return p ? (s === 'on' ? p[0] : s === 'off' ? p[1] : s) : s; }
  if (v.domain === 'person' || v.domain === 'device_tracker') return s === 'not_home' ? 'away' : s;
  if (/^\d{4}-\d\d-\d\dT/.test(s)) return 'ready'; // scenes, buttons and events report the time they last fired
  if (v.domain === 'automation') return s === 'on' ? 'enabled' : s === 'off' ? 'disabled' : s;
  if (v.domain === 'update') return s === 'on' ? 'update' : s === 'off' ? 'current' : s;
  if (v.domain === 'todo') return /^\d+$/.test(s) ? `${s} open` : s;
  if (v.domain === 'sensor' || v.domain === 'number' || v.domain === 'input_number') return v.attributes?.unit_of_measurement ? `${s} ${v.attributes.unit_of_measurement}` : s;
  return s.replace(/_/g, ' ');
}
export const isOn = (v: { domain: string; state: string }) => ['on', 'playing', 'open', 'opening', 'heat', 'cool', 'heat_cool', 'auto', 'home', 'unlocked', 'armed_home', 'armed_away', 'armed_night', 'cleaning', 'active'].includes(v.state);
export const stateOf = (ha: HaApi, id: string): HaState | null => ha.states.get(id) ?? null;
/** A real lamp for counting purposes: not a room/zone group and not one segment of a light strip. */
export function isLamp(v: { entity_id: string; domain: string; attributes: Record<string, any>; hidden?: boolean; category?: string | null }): boolean {
  if (v.domain !== 'light' || v.hidden || v.category) return false;
  const a = v.attributes ?? {};
  if (Array.isArray(a.entity_id) || a.is_hue_group || a.hue_type === 'room' || a.hue_type === 'zone' || a.hue_type === 'grouped_light') return false;
  return !SEGMENT_RE.test(v.entity_id);
}
