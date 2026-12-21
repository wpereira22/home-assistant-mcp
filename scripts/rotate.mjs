#!/usr/bin/env node
// Create or rotate the connector secret for the Home Assistant MCP server, and (optionally) its one Tailscale Funnel route.
//   node scripts/rotate.mjs            new secret -> <config dir>/connector.json -> add Funnel :443 path -> remove ONLY the old /ha/ path
//   node scripts/rotate.mjs --local    new secret only: no Tailscale, the server stays reachable on 127.0.0.1 alone
//   node scripts/rotate.mjs --print    print the current connector URL (no changes)
//   add --quiet to print the URL with the secret hidden (for logs and agent sessions)
// The server picks the new secret up from connector.json's mtime (no restart). The URL is a SECRET: anyone holding it can
// run the home. Publishing needs HA_MCP_PUBLIC_BASE (https://<your-machine>.<your-tailnet>.ts.net). It never touches any serve/Funnel route other than /ha/<old>/mcp and /ha/<new>/mcp on :443, and it
// saves `tailscale serve status --json` to backups/tailscale/ before changing anything and verifies the result after.
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BACKUP_DIR, CONNECTOR_FILE, DEFAULT_PUBLIC_BASE, PORT, SECRET_RE } from '../dist/config.js';
import { connectorPath, newSecret, readConnector, writeSecretFile } from '../dist/secrets.js';

const TS = process.env.TAILSCALE_BIN || 'tailscale';
const FUNNEL_PORT = 443;
const LOCAL = `http://127.0.0.1:${PORT}`;
const PATH_RE = /^\/ha\/[A-Za-z0-9_-]{32,128}\/mcp$/;
const quiet = process.argv.includes('--quiet');
const hide = (s) => String(s).replace(/\/(ha)\/[A-Za-z0-9_-]{20,}\//g, '/$1/<secret>/');
const show = (url) => console.log(quiet ? hide(url) : url);

function ts(args) { return execFileSync(TS, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000 }); }
function serveJson() { return JSON.parse(ts(['serve', 'status', '--json']) || '{}'); }
function snapshot(j) {
  const out = {};
  for (const [hp, w] of Object.entries(j.Web || {})) for (const [p, h] of Object.entries(w.Handlers || {})) out[`${hp} ${p}`] = JSON.stringify(h);
  out.__tcp = JSON.stringify(j.TCP || {});
  out.__funnel = JSON.stringify(j.AllowFunnel || {});
  return out;
}
function die(msg) { console.error(`rotate: ${hide(msg)}`); process.exit(1); }

const old = readConnector();
const localOnly = process.argv.includes('--local');
const base = (old && old.publicBase) || DEFAULT_PUBLIC_BASE;
if (process.argv.includes('--print')) {
  if (!old) die('no connector.json yet; run without --print to create one');
  show((base || LOCAL) + connectorPath(old.secret));
  process.exit(0);
}
if (localOnly) {
  const s = newSecret();
  writeSecretFile(CONNECTOR_FILE, JSON.stringify({ secret: s, publicBase: base, created: new Date().toISOString() }, null, 1) + '\n');
  console.error('rotate: ok: new local secret written; no Tailscale route was touched');
  show(LOCAL + connectorPath(s));
  process.exit(0);
}
if (!base) die('set HA_MCP_PUBLIC_BASE to your public https origin first, or pass --local for a loopback-only secret');

const before = serveJson();
const dir = join(BACKUP_DIR, 'tailscale'); mkdirSync(dir, { recursive: true, mode: 0o700 });
const backup = join(dir, `serve-status-${new Date().toISOString().replace(/[:.]/g, '').slice(0, 15)}-before-rotate.json`);
writeFileSync(backup, JSON.stringify(before, null, 1), { mode: 0o600 });

const hk = `${new URL(base).hostname}:${FUNNEL_PORT}`;
const handlers = (before.Web && before.Web[hk] && before.Web[hk].Handlers) || {};
if (!handlers['/'] && !Object.keys(handlers).length) console.error(`rotate: note: Funnel :${FUNNEL_PORT} has no routes yet on ${hk}`);
let oldPath = null;
if (old) {
  oldPath = connectorPath(old.secret);
  if (!PATH_RE.test(oldPath)) die('old secret has an unexpected shape; refusing');
  if (!handlers[oldPath]) { console.error(`rotate: note: the old path is not in Funnel :${FUNNEL_PORT}; nothing to remove`); oldPath = null; }
  else if (handlers[oldPath].Proxy !== LOCAL + oldPath) die('the old Funnel handler does not point at this server as expected; refusing to touch it');
}

const secret = newSecret();
if (!SECRET_RE.test(secret)) die('secret generation failed');
const newPath = connectorPath(secret);
if (handlers[newPath]) die('new path already exists (?!); refusing');

writeSecretFile(CONNECTOR_FILE, JSON.stringify({ secret, publicBase: base, created: new Date().toISOString() }, null, 1) + '\n');
const rollback = (why) => {
  if (old) writeSecretFile(CONNECTOR_FILE, JSON.stringify({ secret: old.secret, publicBase: base, created: old.created }, null, 1) + '\n');
  die(`${why}; ${old ? 'connector.json restored to the previous secret' : 'no route was added'}`);
};
try { ts(['funnel', '--bg', '--yes', `--https=${FUNNEL_PORT}`, '--set-path', newPath, LOCAL + newPath]); }
catch (e) { rollback(`adding the Funnel path failed (${String(e.stderr || e.message).split('\n')[0].slice(0, 200)})`); }

if (oldPath) {
  if (!PATH_RE.test(oldPath) || oldPath === newPath) die('refusing to remove an unexpected path');
  try { ts(['funnel', `--https=${FUNNEL_PORT}`, '--set-path', oldPath, 'off']); }
  catch (e) { console.error(`rotate: WARNING removing the old Funnel path failed (${hide(String(e.stderr || e.message).split('\n')[0].slice(0, 200))}); the old URL already answers 404 because the server uses the new secret`); }
}

// verify: exactly {+new, -old}; every other route, TCP and AllowFunnel unchanged
const after = serveJson();
const a = snapshot(before), b = snapshot(after);
const added = Object.keys(b).filter((k) => !(k in a));
const removed = Object.keys(a).filter((k) => !(k in b));
const changed = Object.keys(a).filter((k) => k in b && a[k] !== b[k]);
const same = (x, y) => x.length === y.length && x.every((k) => y.includes(k));
if (!same(added, [`${hk} ${newPath}`]) || !same(removed, oldPath ? [`${hk} ${oldPath}`] : []) || changed.length) {
  console.error('rotate: WARNING serve config changed unexpectedly:', hide(JSON.stringify({ added, removed, changed })), `(backup: ${backup})`);
  process.exitCode = 2;
} else console.error(`rotate: ok: one route added${oldPath ? ', the old one removed' : ''}; every other route unchanged (backup: ${backup})`);
show(base + newPath);
