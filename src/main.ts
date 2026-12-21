#!/usr/bin/env node
// Entry point: connect to Home Assistant, serve MCP on 127.0.0.1, publish resource updates as the home changes.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { HA_URL, LIMITS, PORT, ROOT, VERSION, BIND } from './config.js';
import { loadHaToken } from './secrets.js';
import { HaClient } from './ha/client.js';
import { Home, domainOf } from './home.js';
import { createFactory } from './server.js';
import { createHttp } from './http.js';
import { URI } from './resources.js';
import { log } from './log.js';
import { INTEL_NOTIFY_URIS } from './intel/index.js';

const { token, source } = loadHaToken();
log(`ha-mcp ${VERSION} starting; Home Assistant at ${HA_URL}; token from ${source}`);
const ha = new HaClient({ url: HA_URL, token, log });
const home = new Home(ha);
let cardHtml = '<!doctype html><title>card</title><p>card not built</p>';
try { cardHtml = readFileSync(join(ROOT, 'dist', 'card.html'), 'utf8'); } catch { log('ui: dist/card.html missing; run npm run build'); }

const handler = createMcpHandler(createFactory(home, cardHtml), {
  legacy: 'stateless', responseMode: 'auto', maxRequestBodySize: LIMITS.bodyMax, maxSubscriptions: 64,
  onerror: (e) => log(`mcp: ${String(e?.message ?? e).slice(0, 300)}`),
});

// state changes -> resource update notifications (entity at once; area and overview debounced)
const dirtyAreas = new Set<string>(); let flush: NodeJS.Timeout | null = null; let intelFlush: NodeJS.Timeout | null = null; let dirtyAutomations = false;
ha.onState((id) => {
  handler.notify.resourceUpdated(URI.entity(id));
  const v = home.view(id);
  if (v?.area_id) dirtyAreas.add(v.area_id);
  if (domainOf(id) === 'automation') dirtyAutomations = true;
  dirtyAreas.add('');
  if (!flush) flush = setTimeout(() => {
    flush = null;
    for (const a of dirtyAreas) if (a) handler.notify.resourceUpdated(URI.area(a));
    handler.notify.resourceUpdated(URI.overview);
    if (dirtyAutomations) { handler.notify.resourceUpdated(URI.automations); dirtyAutomations = false; }
    dirtyAreas.clear();
  }, 2000);
  // the plain-words status and the anomaly list change slowly: tell subscribers at most every 20 s
  if (!intelFlush) intelFlush = setTimeout(() => { intelFlush = null; for (const u of INTEL_NOTIFY_URIS) handler.notify.resourceUpdated(u); }, 20000);
});
ha.onRegistry(() => { handler.notify.resourceUpdated(URI.areas); handler.notify.resourcesChanged(); });

const http = createHttp({ handler, health: () => ({ ha_connected: ha.connected, ha_version: ha.haVersion, entities: ha.states.size }) });
await ha.start();
const port = await http.listen();
log(`http: listening on http://${BIND}:${port} (MCP at /ha/<secret>/mcp)`);
if (port !== PORT) log(`http: note: bound port ${port} differs from configured ${PORT}`);

function shutdown(sig: string) { log(`${sig}: shutting down`); ha.stop(); void handler.close(); http.server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 2000).unref(); }
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('unhandledRejection', (e) => log(`unhandledRejection: ${String((e as Error)?.message ?? e).slice(0, 300)}`));
