// Thresholds for the intelligence layer. Defaults are meant to be right for most homes; ~/.config/ha-mcp/intel.json
// overrides any of them (re-read when the file changes). Nothing here is secret.
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { CFG_DIR } from '../config.js';

export const INTEL_DEFAULTS = {
  // ---- anomalies ----
  offline_min_minutes: 30,        // unavailable for less than this is a blip, not a flag
  open_minutes: 10,               // a door, window, garage or unlocked lock is flagged after this long
  open_high_minutes: 60,          // and becomes more serious after this long
  empty_room_minutes: 20,         // lights on in a room whose sensors say empty for this long
  empty_room_minutes_night: 5,    // same, during quiet hours
  quiet_hours: [0, 6] as [number, number], // local hours [from, to) that count as night
  presence_stale_hours: 12,       // a phone tracker silent this long is no longer trusted
  presence_silent_hours: 72,      // silent this long is flagged even without contradicting evidence
  battery_low_pct: 20,
  battery_critical_pct: 5,
  stuck_sensor_hours: 24,         // an environment sensor with no report for this long
  stuck_motion_hours: 6,          // a motion sensor "on" for this long
  unresponsive_min_notes: 1,      // "no state change observed" audit notes needed to flag a device
  unresponsive_lookback_writes: 500,
  unresponsive_stale_days: 7,     // unchanged this long (while siblings change) makes it more serious
  automation_never_days: 3,       // enabled this long and never triggered
  automation_idle_days: 60,       // enabled, but last triggered longer ago than this
  climate_gap_degrees: 3,         // °F between setpoint and room (scaled for °C)
  humidity_high_pct: 65,
  max_flags: 8,                   // how many flags the text shows; the rest are counted
  ignore_entities: [] as string[], // globs, e.g. "sensor.backyard_*"
  ignore_kinds: [] as string[],
  // ---- suggestions from history ----
  history_days: 7,                // logbook range (1..14)
  history_cache_minutes: 30,
  history_max_entities: 120,
  pattern_min_days: 3,            // a habit needs this many distinct days
  pattern_window_minutes: 45,     // "about the same time"
  together_seconds: 90,           // changes this close together count as one gesture
  arrive_window_minutes: 20,      // what happens within this long after arriving / before leaving
  // ---- plans ----
  plan_ttl_minutes: 10,
  plan_max_steps: 20,
};
export type IntelConfig = typeof INTEL_DEFAULTS;

let file = join(CFG_DIR, 'intel.json');
let cached: IntelConfig = { ...INTEL_DEFAULTS };
let mtime = -2;
/** Tests point this at a temp file. */
export function setIntelConfigFile(f: string): void { file = f; mtime = -2; }

/** Only well-formed values of the right type replace a default; anything else is ignored rather than trusted. */
function merge(j: Record<string, unknown>): IntelConfig {
  const o: Record<string, unknown> = { ...INTEL_DEFAULTS };
  for (const [k, def] of Object.entries(INTEL_DEFAULTS)) {
    const v = j[k]; if (v === undefined) continue;
    if (typeof def === 'number') { if (typeof v === 'number' && Number.isFinite(v) && v >= 0) o[k] = v; }
    else if (k === 'quiet_hours') { if (Array.isArray(v) && v.length === 2 && v.every((n) => Number.isInteger(n) && n >= 0 && n <= 24)) o[k] = v; }
    else if (Array.isArray(def)) { if (Array.isArray(v)) o[k] = v.filter((x) => typeof x === 'string').slice(0, 200); }
  }
  const c = o as IntelConfig;
  c.history_days = Math.min(14, Math.max(1, Math.round(c.history_days)));
  c.plan_ttl_minutes = Math.min(60, Math.max(1, c.plan_ttl_minutes));
  c.plan_max_steps = Math.min(40, Math.max(1, Math.round(c.plan_max_steps)));
  c.max_flags = Math.min(30, Math.max(1, Math.round(c.max_flags)));
  return c;
}

export function intelConfig(): IntelConfig {
  let m = -1; try { m = statSync(file).mtimeMs; } catch { /* no file: defaults */ }
  if (m !== mtime) {
    mtime = m;
    try { cached = m < 0 ? { ...INTEL_DEFAULTS } : merge(JSON.parse(readFileSync(file, 'utf8'))); }
    catch { cached = { ...INTEL_DEFAULTS }; }
  }
  return cached;
}

export function globMatch(patterns: string[], id: string): boolean {
  return patterns.some((p) => new RegExp('^' + p.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$').test(id));
}
