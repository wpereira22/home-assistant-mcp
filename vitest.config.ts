import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defineConfig } from 'vitest/config';
// HA_MCP_CFG_DIR points at an empty temp folder so the tests never read a real ~/.config/ha-mcp (policy.json, env file).
export default defineConfig({ test: { include: ['test/**/*.test.ts'], testTimeout: 20000, hookTimeout: 20000, pool: 'forks', fileParallelism: false, env: { HA_MCP_CFG_DIR: join(tmpdir(), 'ha-mcp-test-config') } } });
