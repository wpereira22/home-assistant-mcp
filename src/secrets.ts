// Secret-file helpers and the HA token loader. Nothing here logs or returns a secret to a caller that prints it.
import { readFileSync, writeFileSync, renameSync, chmodSync, mkdirSync, statSync } from 'node:fs';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { dirname } from 'node:path';
import { CFG_DIR, CONNECTOR_FILE, DEFAULT_PUBLIC_BASE, HA_TOKEN_FILE, HA_TOKEN_KEYCHAIN, PATH_PREFIX, SECRET_RE } from './config.js';

export const sha256 = (s: string) => createHash('sha256').update(String(s)).digest();
/** Length-independent constant-time string compare (compares sha256 digests). */
export function safeEqual(a: string, b: string): boolean { return timingSafeEqual(sha256(a), sha256(b)); }
export const newSecret = () => randomBytes(32).toString('base64url'); // 256 bits, 43 url-safe chars

export function writeSecretFile(file: string, content: string): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  try { chmodSync(dirname(file), 0o700); } catch { /* not ours */ }
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, content, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
  chmodSync(file, 0o600);
}

export interface Connector { secret: string; publicBase: string; created: string | null }
export function readConnector(file = CONNECTOR_FILE): Connector | null {
  try {
    const j = JSON.parse(readFileSync(file, 'utf8'));
    if (!j || typeof j.secret !== 'string' || !SECRET_RE.test(j.secret)) return null;
    return { secret: j.secret, publicBase: typeof j.publicBase === 'string' ? j.publicBase : DEFAULT_PUBLIC_BASE, created: j.created || null };
  } catch { return null; }
}
export function connectorMtime(file = CONNECTOR_FILE): number { try { return statSync(file).mtimeMs; } catch { return 0; } }
export const connectorPath = (secret: string) => `${PATH_PREFIX}/${secret}/mcp`;
export { CFG_DIR };

/** Returns the HA long-lived token, or throws with a message that names the sources tried (never the token). */
export function loadHaToken(): { token: string; source: string } {
  if (process.env.HA_TOKEN) return { token: process.env.HA_TOKEN.trim(), source: 'env HA_TOKEN' };
  if (HA_TOKEN_KEYCHAIN && process.platform === 'darwin') {
    try {
      const t = execFileSync('/usr/bin/security', ['find-generic-password', '-s', HA_TOKEN_KEYCHAIN, '-w'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }).trim();
      if (t) return { token: t, source: `keychain item "${HA_TOKEN_KEYCHAIN}"` };
    } catch { /* no such item: fall through to the file */ }
  }
  try {
    const t = readFileSync(HA_TOKEN_FILE, 'utf8').trim();
    if (t) return { token: t, source: `file ${HA_TOKEN_FILE}` };
  } catch { /* fall through */ }
  throw new Error(`no Home Assistant token: tried keychain item "${HA_TOKEN_KEYCHAIN}" and ${HA_TOKEN_FILE}`);
}
