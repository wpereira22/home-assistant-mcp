// Paths, limits and environment. No secret is ever logged or printed from here.
// Every machine-specific value is an environment variable. An optional env file (HA_MCP_ENV_FILE, default
// <config dir>/ha-mcp.env, KEY=VALUE lines) is read at start; variables already set in the environment win.
// See config/ha-mcp.env.example. The Home Assistant token is never read from that file: see src/secrets.ts.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const env = process.env;
/** KEY=VALUE lines; blank lines and # comments ignored; optional quotes stripped. HA_TOKEN is refused here on purpose. */
export function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of String(text).split(/\r?\n/)) {
    const m = /^\s*([A-Z][A-Z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!m || m[1] === 'HA_TOKEN') continue;
    out[m[1]!] = m[2]!.replace(/^(["'])(.*)\1$/, '$2');
  }
  return out;
}
{
  const file = env.HA_MCP_ENV_FILE || join(env.HA_MCP_CFG_DIR || join(homedir(), '.config/ha-mcp'), 'ha-mcp.env');
  try { for (const [k, v] of Object.entries(parseEnvFile(readFileSync(file, 'utf8')))) if (env[k] === undefined) env[k] = v; } catch { /* no env file: the environment alone decides */ }
}
export const ROOT = env.HA_MCP_ROOT || join(dirname(fileURLToPath(import.meta.url)), '..');
export const CFG_DIR = env.HA_MCP_CFG_DIR || join(homedir(), '.config/ha-mcp');
export const CONNECTOR_FILE = join(CFG_DIR, 'connector.json');
export const POLICY_FILE = join(CFG_DIR, 'policy.json');
export const LOG_DIR = env.HA_MCP_LOG_DIR || join(ROOT, 'logs');
export const WRITES_LOG = join(LOG_DIR, 'writes.jsonl');
export const BACKUP_DIR = env.HA_MCP_BACKUP_DIR || join(ROOT, 'backups');

export const PORT = Number(env.HA_MCP_PORT || 8821);
export const BIND = '127.0.0.1'; // never anything else: a public path, if you want one, is a tunnel or reverse proxy -> loopback
/** Public https origin of that tunnel (e.g. a Tailscale Funnel host), used for the connector URL and the Host allowlist. Empty = local only. */
export const DEFAULT_PUBLIC_BASE = (env.HA_MCP_PUBLIC_BASE || '').replace(/\/+$/, '');
export const PATH_PREFIX = '/ha';
export const SECRET_RE = /^[A-Za-z0-9_-]{32,128}$/;

export const HA_URL = (env.HA_URL || env.HASS_SERVER || 'http://homeassistant.local:8123').replace(/\/+$/, '');
/** Token lookup order: macOS keychain item (service HA_TOKEN_KEYCHAIN, default "ha-mcp"), then HA_TOKEN_FILE (default ~/.ha_token). */
export const HA_TOKEN_FILE = env.HA_TOKEN_FILE || join(homedir(), '.ha_token');
export const HA_TOKEN_KEYCHAIN = env.HA_TOKEN_KEYCHAIN ?? 'ha-mcp';

export const READ_ONLY = env.HA_MCP_READONLY === '1';

/** IANA zone used for quiet hours, e.g. "Europe/Lisbon". Empty = the clock of the machine this server runs on. */
export const TIME_ZONE = (() => { const tz = (env.HA_MCP_TZ || '').trim(); if (!tz) return ''; try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return tz; } catch { return ''; } })();
/** Hours [from, to) during which anything that speaks aloud needs a confirmation. HA_MCP_QUIET_HOURS="22-7" (the default); "0-0" switches the rule off. */
export const QUIET_HOURS: [number, number] = (() => {
  const m = /^\s*(\d{1,2})\s*-\s*(\d{1,2})\s*$/.exec(env.HA_MCP_QUIET_HOURS || '');
  const a = m ? Number(m[1]) : 22, b = m ? Number(m[2]) : 7;
  return a <= 24 && b <= 24 ? [a % 24, b % 24] : [22, 7];
})();
/** Extra entity domains that always need a confirmation, on top of the built-in list in src/safety.ts (which cannot be shortened from here). HA_MCP_CONFIRM_DOMAINS="climate,vacuum". */
export const EXTRA_CONFIRM_DOMAINS: string[] = (env.HA_MCP_CONFIRM_DOMAINS || '').split(',').map((s) => s.trim().toLowerCase()).filter((s) => /^[a-z][a-z0-9_]*$/.test(s));
/** The to-do list ha_todo uses when none is named (matched by name, or as todo.<name>). */
export const DEFAULT_TODO_LIST = (env.HA_MCP_DEFAULT_TODO_LIST || 'Tasks').trim();
/**
 * Which tools ask the chat client to draw a card. A client decides that from the tool list, before it sees any result, so
 * one result cannot opt out: the choice is made per tool here.
 *   actions (default)  tools that change something, plans, and ha_show; a plain read draws nothing
 *   all                every tool, as before 2.1
 *   none               no cards at all
 * One connection can choose for itself with ?cards=none on the endpoint URL or the header x-ha-mcp-cards.
 */
export type CardMode = 'actions' | 'all' | 'none';
export const cardMode = (v: unknown): CardMode | undefined => { const s = String(v ?? '').trim().toLowerCase(); return s === 'actions' || s === 'all' || s === 'none' ? s : undefined; };
export const CARDS: CardMode = cardMode(env.HA_MCP_CARDS) ?? 'actions';
export const VERSION = '2.1.0';

const MIN = 60_000, HOUR = 3_600_000;
export type Rule = [count: number, windowMs: number];
export const LIMITS = {
  badPaths: [10, 10 * MIN] as Rule, blockMs: 15 * MIN,
  client: [[120, MIN], [2400, HOUR]] as Rule[],
  global: [[600, MIN], [8000, HOUR]] as Rule[],
  writeClient: [[30, MIN], [400, HOUR]] as Rule[],
  writeGlobal: [[60, MIN], [800, HOUR]] as Rule[],
  sensitive: [[6, MIN], [30, HOUR]] as Rule[],
  camera: [[12, MIN], [120, HOUR]] as Rule[],
  bodyMax: 1024 * 1024,
  bulkConfirm: 25, // a single write touching more entities than this needs confirm=true
  confirmTtlMs: 5 * MIN,
};
