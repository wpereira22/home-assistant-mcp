// Append-only write log: one JSON line per write attempt (done, failed, previewed, blocked) in logs/writes.jsonl.
import { appendFileSync, mkdirSync, statSync, renameSync, readFileSync, existsSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomBytes } from 'node:crypto';
import { WRITES_LOG } from './config.js';
import { currentCtx } from './context.js';
import { scrub } from './log.js';

export interface WriteRecord {
  id: string; ts: string; client: string; source: string; tool: string;
  result: 'ok' | 'error' | 'preview' | 'blocked' | 'rate_limited';
  action: string; entities?: string[]; data?: unknown; sensitive?: boolean; confirmed?: boolean;
  before?: Record<string, unknown>; after?: Record<string, unknown>; error?: string; ms?: number; note?: string;
}
const MAX_BYTES = 20 * 1024 * 1024;
let file = WRITES_LOG;
export function setAuditFile(f: string) { file = f; }
export const newWriteId = () => `w_${Date.now().toString(36)}${randomBytes(3).toString('hex')}`;

const REDACT = /^(code|pin|password|passcode|token|access_token|api_key|secret)$/i;
/** A copy that is safe to log or show: codes and tokens hidden, long text and lists cut. */
export function clean(v: unknown, depth = 0): unknown {
  if (depth > 6) return '…';
  if (typeof v === 'string') return v.length > 600 ? scrub(v.slice(0, 600)) + '…' : scrub(v);
  if (Array.isArray(v)) return v.slice(0, 100).map((x) => clean(x, depth + 1));
  if (v && typeof v === 'object') { const o: Record<string, unknown> = {}; for (const [k, x] of Object.entries(v)) o[k] = REDACT.test(k) ? '<redacted>' : clean(x, depth + 1); return o; }
  return v;
}

export function audit(rec: Omit<WriteRecord, 'ts' | 'client' | 'source' | 'id'> & { id?: string }): string {
  const ctx = currentCtx();
  const id = rec.id ?? newWriteId();
  const line: WriteRecord = { ...rec, id, ts: new Date().toISOString(), client: ctx.client, source: ctx.source, data: clean(rec.data), before: clean(rec.before) as any, after: clean(rec.after) as any, error: rec.error ? scrub(rec.error).slice(0, 500) : undefined };
  try {
    mkdirSync(dirname(file), { recursive: true });
    try { if (statSync(file).size > MAX_BYTES) renameSync(file, `${file}.${new Date().toISOString().replace(/[:.]/g, '-')}.old`); } catch { /* first write */ }
    appendFileSync(file, JSON.stringify(line) + '\n', { mode: 0o600 });
  } catch (e) {
    process.stderr.write(`audit: could not write ${file}: ${(e as Error).message}\n`);
    throw new Error('write log unavailable; refusing to act without an audit trail');
  }
  return id;
}

/** Called before any write runs: no audit trail, no action. */
export function assertAuditWritable(): void {
  try { mkdirSync(dirname(file), { recursive: true }); appendFileSync(file, '', { mode: 0o600 }); }
  catch { throw new Error('write log unavailable; refusing to act without an audit trail'); }
}

export function recentWrites(n = 20): WriteRecord[] {
  if (!existsSync(file)) return [];
  const lines = readFileSync(file, 'utf8').trimEnd().split('\n');
  return lines.slice(-n).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean).reverse();
}
export function findWrite(id: string): WriteRecord | null {
  if (!existsSync(file)) return null;
  const lines = readFileSync(file, 'utf8').trimEnd().split('\n');
  for (let i = lines.length - 1; i >= 0; i--) { if (lines[i]!.includes(`"${id}"`)) { try { const r = JSON.parse(lines[i]!); if (r.id === id) return r; } catch { /* skip */ } } }
  return null;
}
