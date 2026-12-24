// Loopback-only HTTP front door: the MCP endpoint lives at /ha/<256-bit secret>/mcp
// (exact path, constant-time compare, plain 404 otherwise, repeated bad paths get blocked), with per-client and global
// rate limits and a Host allowlist. Any Origin may call: the secret path is the credential. If the server is published at all, the tunnel or reverse proxy (the author used
// Tailscale Funnel on :443) forwards only that exact path here.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { toNodeHandler } from '@modelcontextprotocol/node';
import type { McpHttpHandler } from '@modelcontextprotocol/server';
import { BIND, LIMITS, PORT, VERSION, cardMode } from './config.js';
import { connectorMtime, connectorPath, readConnector, safeEqual } from './secrets.js';
import { hit } from './ratelimit.js';
import { requestCtx } from './context.js';
import { log } from './log.js';

const CORS: Record<string, string> = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'POST, GET, OPTIONS',
  'access-control-allow-headers': 'content-type, accept, mcp-protocol-version, mcp-session-id, mcp-method, mcp-name, last-event-id, x-ha-mcp-client, x-ha-mcp-cards',
  'access-control-expose-headers': 'mcp-protocol-version',
  'access-control-max-age': '600',
};
interface ClientState { hits: number[]; bad: number[]; blockedUntil: number; seen: number }

export interface HttpOptions { handler: McpHttpHandler; health: () => Record<string, unknown>; connectorFile?: string; port?: number; allowedHosts?: string[] }

export function createHttp(opts: HttpOptions): { server: Server; listen: () => Promise<number> } {
  const node = toNodeHandler(opts.handler);
  let secretPath: string | null = null, mtime = -1, publicHost: string | null = null;
  function currentPath(): string | null {
    const m = connectorMtime(opts.connectorFile);
    if (m !== mtime) {
      mtime = m;
      const c = readConnector(opts.connectorFile);
      secretPath = c ? connectorPath(c.secret) : null;
      try { publicHost = c ? new URL(c.publicBase).hostname : null; } catch { publicHost = null; }
      log(`http: connector secret ${c ? 'loaded' : 'missing; the MCP endpoint answers 404 until scripts/rotate.mjs creates one'}`);
    }
    return secretPath;
  }
  const clients = new Map<string, ClientState>();
  const globalHits: number[] = [];
  function state(key: string, now: number): ClientState {
    let s = clients.get(key);
    if (!s) {
      if (clients.size >= 5000) { for (const [k, v] of clients) if (v.blockedUntil < now && now - v.seen > 3_600_000) clients.delete(k); if (clients.size >= 5000) clients.delete(clients.keys().next().value as string); }
      s = { hits: [], bad: [], blockedUntil: 0, seen: now }; clients.set(key, s);
    }
    s.seen = now; return s;
  }
  // Tailscale serve/funnel appends the peer address to X-Forwarded-For, so the right-most entry is the one the proxy saw.
  function clientKey(req: IncomingMessage): string {
    const xff = String(req.headers['x-forwarded-for'] || '').split(',').map((s) => s.trim()).filter(Boolean);
    if (xff.length) return xff[xff.length - 1]!.slice(0, 64);
    // a loopback caller may name itself (x-ha-mcp-client: kiosk) to get its own rate-limit bucket and audit label
    const name = String(req.headers['x-ha-mcp-client'] || '').toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 24);
    return name && !viaProxy(req) ? `local:${name}` : (req.socket?.remoteAddress || '?').slice(0, 64);
  }
  const viaProxy = (req: IncomingMessage) => !!(req.headers['x-forwarded-for'] || req.headers['x-forwarded-host'] || req.headers['tailscale-funnel-request']);
  function plain404(req: IncomingMessage, res: ServerResponse) { req.resume(); res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'content-length': 9, 'cache-control': 'no-store' }); res.end('not found'); }
  function json(res: ServerResponse, code: number, obj: unknown, extra: Record<string, string> = {}) { const b = JSON.stringify(obj); res.writeHead(code, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(b), 'cache-control': 'no-store', ...CORS, ...extra }); res.end(b); }
  const rpcErr = (code: number, message: string) => ({ jsonrpc: '2.0', id: null, error: { code, message } });
  const badLogAt = new Map<string, number>();

  const server = createServer((req, res) => {
    void (async () => {
      const now = Date.now();
      const key = clientKey(req);
      const st = state(key, now);
      let url: URL;
      try { url = new URL(req.url || '/', 'http://localhost'); } catch { return plain404(req, res); }
      if (st.blockedUntil > now) return plain404(req, res);
      // local-only health probe: never reachable through the proxy
      if (url.pathname === '/healthz' && !viaProxy(req) && req.method === 'GET') { req.resume(); return json(res, 200, { ok: true, version: VERSION, ...opts.health() }); }
      const p = currentPath();
      if (!p || !safeEqual(url.pathname, p)) {
        while (st.bad.length && now - st.bad[0]! >= LIMITS.badPaths[1]) st.bad.shift();
        st.bad.push(now);
        if (st.bad.length > LIMITS.badPaths[0]) { st.blockedUntil = now + LIMITS.blockMs; st.bad = []; log(`http: client ${key} blocked for 15 min after repeated bad paths`); }
        else if (now - (badLogAt.get(key) || 0) > 60_000) { badLogAt.set(key, now); if (badLogAt.size > 2000) badLogAt.clear(); log(`http: bad path from ${key}`); }
        return plain404(req, res);
      }
      // Host allowlist (DNS rebinding); the secret path is still the credential.
      const host = String(req.headers.host || '').replace(/:\d+$/, '').toLowerCase();
      const hosts = new Set(['127.0.0.1', 'localhost', '[::1]', ...(publicHost ? [publicHost] : []), ...(opts.allowedHosts ?? [])]);
      if (!hosts.has(host)) { req.resume(); return json(res, 403, rpcErr(-32000, 'forbidden host')); }
      if (hit(st.hits, LIMITS.client, now) || hit(globalHits, LIMITS.global, now)) { req.resume(); return json(res, 429, rpcErr(-32000, 'rate limited: too many requests'), { 'retry-after': '60' }); }
      if (req.method === 'OPTIONS') { req.resume(); res.writeHead(204, { ...CORS, 'content-length': 0 }); return res.end(); }
      const declared = Number(req.headers['content-length'] || 0);
      if (declared > LIMITS.bodyMax) { req.resume(); return json(res, 413, rpcErr(-32600, 'request body too large'), { connection: 'close' }); }
      for (const [k, v] of Object.entries(CORS)) res.setHeader(k, v);
      res.setHeader('cache-control', 'no-store');
      await requestCtx.run({ client: key, source: viaProxy(req) ? 'public' : 'local', cards: cardMode(url.searchParams.get('cards') ?? req.headers['x-ha-mcp-cards']) }, () => node(req, res));
    })().catch((e) => {
      log(`http: handler error: ${String((e as Error)?.message ?? e).slice(0, 300)}`);
      if (!res.headersSent) json(res, 500, rpcErr(-32603, 'internal error')); else res.end();
    });
  });
  server.requestTimeout = 0; // subscription streams stay open
  server.headersTimeout = 20_000;
  return { server, listen: () => new Promise((resolve, reject) => { server.once('error', reject); server.listen(opts.port ?? PORT, BIND, () => resolve((server.address() as any).port)); }) };
}
