// History and logbook, reduced to something an agent can read: transitions for discrete states, stats + a short series for numbers.
import type { HaApi } from './ha/types.js';

/** ISO timestamp, or a relative span such as "90m", "6h", "2d", "1w" (meaning that long ago). */
export function parseWhen(v: string | undefined, fallbackMsAgo: number, now = Date.now()): Date {
  if (!v) return new Date(now - fallbackMsAgo);
  const m = /^\s*-?(\d+(?:\.\d+)?)\s*(m|min|mins|minutes?|h|hr|hrs|hours?|d|days?|w|weeks?)\s*(ago)?\s*$/i.exec(v);
  if (m) {
    const n = parseFloat(m[1]!); const u = m[2]!.toLowerCase()[0]!;
    const ms = u === 'm' ? 60_000 : u === 'h' ? 3_600_000 : u === 'd' ? 86_400_000 : 604_800_000;
    return new Date(now - n * ms);
  }
  if (/^now$/i.test(v.trim())) return new Date(now);
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) throw new Error(`cannot read time "${v}": use ISO 8601 or a span like 6h, 2d`);
  return d;
}

export interface Series {
  entity_id: string; kind: 'numeric' | 'discrete'; samples: number;
  min?: number; max?: number; mean?: number; first?: number; last?: number; unit?: string; points?: [string, number][];
  transitions?: { at: string; state: string }[]; durations?: Record<string, number>; truncated?: boolean;
}

export async function getHistory(ha: HaApi, entityIds: string[], start: Date, end: Date, maxPoints = 48): Promise<Series[]> {
  const q = `filter_entity_id=${encodeURIComponent(entityIds.join(','))}&end_time=${encodeURIComponent(end.toISOString())}&minimal_response&no_attributes&significant_changes_only=0`;
  const r = await ha.rest('GET', `/api/history/period/${encodeURIComponent(start.toISOString())}?${q}`, undefined, { timeoutMs: 30000 });
  if (!r.ok || !Array.isArray(r.json)) throw new Error(`history request failed (HTTP ${r.status})`);
  const out: Series[] = [];
  const byId = new Map<string, any[]>();
  for (const rows of r.json as any[][]) { if (rows?.length) byId.set(rows[0].entity_id, rows); }
  for (const id of entityIds) {
    const rows = byId.get(id) ?? [];
    const pts = rows.map((x) => ({ t: new Date(x.last_changed ?? x.last_updated).getTime(), s: String(x.state) })).filter((p) => Number.isFinite(p.t));
    const nums = pts.filter((p) => p.s !== '' && !Number.isNaN(Number(p.s))).map((p) => ({ t: p.t, v: Number(p.s) }));
    const unit = ha.states.get(id)?.attributes?.unit_of_measurement;
    if (nums.length >= Math.max(2, pts.length * 0.7)) {
      let min = Infinity, max = -Infinity, area = 0, span = 0;
      for (let i = 0; i < nums.length; i++) {
        const p = nums[i]!; min = Math.min(min, p.v); max = Math.max(max, p.v);
        const next = i + 1 < nums.length ? nums[i + 1]!.t : end.getTime();
        const dt = Math.max(0, next - p.t); area += p.v * dt; span += dt;
      }
      const round = (n: number) => Math.round(n * 100) / 100;
      const step = Math.max(1, Math.ceil(nums.length / maxPoints));
      const points: [string, number][] = [];
      for (let i = 0; i < nums.length; i += step) { const chunk = nums.slice(i, i + step); points.push([new Date(chunk[0]!.t).toISOString(), round(chunk.reduce((a, b) => a + b.v, 0) / chunk.length)]); }
      out.push({ entity_id: id, kind: 'numeric', samples: nums.length, min: round(min), max: round(max), mean: round(span ? area / span : nums[0]!.v), first: nums[0]!.v, last: nums[nums.length - 1]!.v, unit, points });
    } else {
      const transitions: { at: string; state: string }[] = []; const durations: Record<string, number> = {};
      for (let i = 0; i < pts.length; i++) {
        const p = pts[i]!; if (i && pts[i - 1]!.s === p.s) continue;
        transitions.push({ at: new Date(p.t).toISOString(), state: p.s });
      }
      for (let i = 0; i < pts.length; i++) { const p = pts[i]!; const next = i + 1 < pts.length ? pts[i + 1]!.t : end.getTime(); durations[p.s] = (durations[p.s] ?? 0) + Math.max(0, next - p.t) / 60000; }
      for (const k of Object.keys(durations)) durations[k] = Math.round(durations[k]!);
      const cap = 60;
      out.push({ entity_id: id, kind: 'discrete', samples: pts.length, transitions: transitions.slice(-cap), durations, truncated: transitions.length > cap || undefined });
    }
  }
  return out;
}

export interface LogEntry { when: string; name: string; message: string; entity_id?: string; by?: string }
export async function getLogbook(ha: HaApi, start: Date, end: Date, entityIds: string[] | undefined, limit = 60): Promise<{ entries: LogEntry[]; total: number }> {
  const qs = [`end_time=${encodeURIComponent(end.toISOString())}`];
  if (entityIds?.length) qs.push(`entity=${encodeURIComponent(entityIds.join(','))}`);
  const r = await ha.rest('GET', `/api/logbook/${encodeURIComponent(start.toISOString())}?${qs.join('&')}`, undefined, { timeoutMs: 30000 });
  if (!r.ok || !Array.isArray(r.json)) throw new Error(`logbook request failed (HTTP ${r.status})`);
  const all = (r.json as any[]).map((e) => ({
    when: e.when, name: String(e.name ?? e.entity_id ?? ''), entity_id: e.entity_id,
    message: String(e.message ?? (e.state !== undefined ? `changed to ${e.state}` : '')).slice(0, 200),
    by: e.context_user_id ? 'user' : e.context_event_type === 'automation_triggered' || e.context_domain === 'automation' ? `automation ${e.context_name ?? ''}`.trim() : e.context_domain ? `${e.context_domain}${e.context_name ? ' ' + e.context_name : ''}` : undefined,
  }));
  return { entries: all.slice(-limit).reverse(), total: all.length };
}

export type StatPeriod = 'hour' | 'day' | 'week' | 'month';
export interface StatSeries { entity_id: string; unit?: string; kind: 'measurement' | 'total'; buckets: { start: string; mean?: number; min?: number; max?: number; change?: number }[]; min?: number; max?: number; mean?: number; total?: number }
/**
 * Long-term statistics (what the Energy dashboard and month-long graphs use): one bucket per hour, day, week or month.
 * Only sensors with a state class have them; ids without any are simply missing from the result.
 */
export async function getStatistics(ha: HaApi, entityIds: string[], start: Date, end: Date, period: StatPeriod): Promise<StatSeries[]> {
  const raw = await ha.ws<Record<string, any[]>>({ type: 'recorder/statistics_during_period', start_time: start.toISOString(), end_time: end.toISOString(), statistic_ids: entityIds, period, types: ['mean', 'min', 'max', 'change'] });
  const round = (n: number) => Math.round(n * 100) / 100;
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? round(v) : undefined);
  const out: StatSeries[] = [];
  for (const id of entityIds) {
    const rows = raw?.[id]; if (!Array.isArray(rows) || !rows.length) continue;
    const buckets = rows.map((r) => ({ start: new Date(typeof r.start === 'number' ? r.start : r.start).toISOString(), mean: num(r.mean), min: num(r.min), max: num(r.max), change: num(r.change) }));
    const means = buckets.filter((b) => b.mean !== undefined);
    const s: StatSeries = { entity_id: id, unit: ha.states.get(id)?.attributes?.unit_of_measurement, kind: means.length ? 'measurement' : 'total', buckets };
    if (means.length) { s.min = round(Math.min(...buckets.map((b) => b.min ?? b.mean!).filter((n) => n !== undefined))); s.max = round(Math.max(...buckets.map((b) => b.max ?? b.mean!).filter((n) => n !== undefined))); s.mean = round(means.reduce((a, b) => a + b.mean!, 0) / means.length); }
    else s.total = round(buckets.reduce((a, b) => a + (b.change ?? 0), 0));
    out.push(s);
  }
  return out;
}
