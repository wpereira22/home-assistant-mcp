// Sliding-window rate limits.
import type { Rule } from './config.js';

function prune(hits: number[], now: number, maxMs: number) { while (hits.length && now - hits[0]! >= maxMs) hits.shift(); }
function over(hits: number[], rules: Rule[], now: number): boolean {
  for (const [n, ms] of rules) { let c = 0; for (let i = hits.length - 1; i >= 0 && now - hits[i]! < ms; i--) c++; if (c >= n) return true; }
  return false;
}
/** Records a hit unless the limit is already reached; returns true when limited. */
export function hit(hits: number[], rules: Rule[], now = Date.now()): boolean {
  prune(hits, now, Math.max(...rules.map((r) => r[1])));
  if (over(hits, rules, now)) return true;
  hits.push(now);
  return false;
}

/** Keyed limiter with bounded memory. */
export class Limiter {
  private map = new Map<string, number[]>();
  constructor(private rules: Rule[], private maxKeys = 5000) {}
  limited(key: string, now = Date.now()): boolean {
    let h = this.map.get(key);
    if (!h) {
      if (this.map.size >= this.maxKeys) this.map.delete(this.map.keys().next().value as string);
      h = []; this.map.set(key, h);
    }
    return hit(h, this.rules, now);
  }
}
