import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockHa, TOKEN } from './mock-ha.js';
import { HaClient } from '../src/ha/client.js';
import { Home } from '../src/home.js';
import { setAuditFile } from '../src/audit.js';

/** Starts a mock Home Assistant and a connected client. `prepare` runs before the client connects: add fixtures there (mock.addEntity, mock.areas.push, mock.history[...]). */
export async function setup(prepare?: (mock: MockHa) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'ha-mcp-test-'));
  const auditFile = join(dir, 'writes.jsonl');
  setAuditFile(auditFile);
  const mock = new MockHa();
  prepare?.(mock);
  const url = await mock.start();
  const ha = new HaClient({ url, token: TOKEN });
  await ha.start();
  for (let i = 0; i < 100 && !ha.connected; i++) await new Promise((r) => setTimeout(r, 30));
  if (!ha.connected) throw new Error('mock HA did not connect');
  const home = new Home(ha);
  return { dir, auditFile, mock, ha, home, async teardown() { ha.stop(); await mock.stop(); } };
}
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
