// A real MCP client talking to the core tools over HTTP, with the mock Home Assistant behind them. Only the core modules
// are registered (tools, resources, prompts), so these tests do not depend on other feature folders.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { McpServer, createMcpHandler } from '@modelcontextprotocol/server';
import { setup } from './helpers.js';
import type { MockHa } from './mock-ha.js';
import { createHttp } from '../src/http.js';
import { registerTools } from '../src/tools.js';
import { registerResources } from '../src/resources.js';
import { registerPrompts } from '../src/prompts.js';

const SECRET = 'coresecret_abcdefghijklmnopqrstuvwxyz_0123456789';
export interface Called { raw: any; text: string; sc: Record<string, any>; card: Record<string, any> | undefined; isError: boolean }

export async function harness(prepare?: (mock: MockHa) => void) {
  const t = await setup(prepare);
  const connector = join(t.dir, 'connector.json');
  writeFileSync(connector, JSON.stringify({ secret: SECRET, publicBase: 'https://example.test' }));
  let toolNames: string[] = [];
  const handler = createMcpHandler(() => {
    const server = new McpServer({ name: 'core-test', version: '0' }, { capabilities: { resources: { subscribe: true, listChanged: true }, tools: { listChanged: false }, prompts: { listChanged: false } } } as any);
    toolNames = registerTools(server, t.home); registerResources(server, t.home, '<!doctype html><p>card</p>'); registerPrompts(server);
    return server;
  }, { legacy: 'stateless' });
  const http = createHttp({ handler, health: () => ({ ha_connected: t.ha.connected }), connectorFile: connector, port: 0 });
  const base = `http://127.0.0.1:${await http.listen()}`;
  const client = new Client({ name: 'vitest-core', version: '1.0.0' }, { versionNegotiation: { mode: 'auto' } } as any);
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/ha/${SECRET}/mcp`)));
  const call = async (name: string, args: Record<string, unknown> = {}): Promise<Called> => {
    const raw: any = await client.callTool({ name, arguments: args });
    return { raw, text: String(raw.content?.find((c: any) => c.type === 'text')?.text ?? ''), sc: raw.structuredContent ?? {}, card: raw.structuredContent?.card, isError: !!raw.isError };
  };
  return {
    ...t, client, call, names: () => toolNames,
    /** calls made to the mock since the last reset, as "domain.service" */
    services: () => t.mock.calls.map((c) => `${c.domain}.${c.service}`),
    async close() { await client.close().catch(() => {}); await handler.close(); http.server.closeAllConnections(); http.server.close(); await t.teardown(); },
  };
}
