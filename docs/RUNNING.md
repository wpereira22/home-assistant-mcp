# Run it

Needs Node 22 or newer and a Home Assistant long-lived access token.

1. Install and build.

   ```bash
   npm install
   npm run build
   ```

2. Configure. Copy `config/ha-mcp.env.example` to `~/.config/ha-mcp/ha-mcp.env` and edit it: Home Assistant URL, token location, time zone, quiet hours, extra confirmation domains. The same variables can be set in the process environment instead, which wins over the file. Optional: `config/policy.example.json` to `~/.config/ha-mcp/policy.json` for per-entity rules, `config/intel.example.json` to `~/.config/ha-mcp/intel.json` for thresholds.

3. Supply the token (next section).

4. Create the connector secret. The MCP endpoint answers 404 until this exists.

   ```bash
   node scripts/rotate.mjs --local
   ```

   It writes `~/.config/ha-mcp/connector.json` (mode 600) and prints the endpoint URL, `http://127.0.0.1:8821/ha/<secret>/mcp`. That URL is the credential: treat it like a password.

5. Start it.

   ```bash
   npm start
   curl -s http://127.0.0.1:8821/healthz
   ```

   To keep it running on macOS, `config/com.example.ha-mcp.plist` is an example launchd agent. The author's own agent used a personal bundle id; it is `com.example.ha-mcp` here.

## The token

The token is never in this repository and never in the env file (`HA_TOKEN` there is ignored). The server reads it at start from the first of these that has one, and logs only where it came from:

1. the `HA_TOKEN` environment variable of the process;
2. on macOS, a keychain item whose service name is `HA_TOKEN_KEYCHAIN` (default `ha-mcp`): `security add-generic-password -U -s ha-mcp -a ha-mcp -w`, then paste the token at the prompt;
3. the file named by `HA_TOKEN_FILE` (default `~/.ha_token`), one line, mode 600.

A dedicated Home Assistant user for this server is worth having: its actions show under their own name in the logbook and its token can be revoked alone. Editing automations needs an administrator.

## Connect an MCP client

The server speaks Streamable HTTP. There is no OAuth and no API key field: the URL is the credential.

- **Claude Code:** `claude mcp add --transport http home-assistant "http://127.0.0.1:8821/ha/<secret>/mcp"`
- **Any other MCP client with HTTP transport:** add a remote server with that URL.
- **A client that runs elsewhere** needs the endpoint published. The author used Tailscale Funnel: set `HA_MCP_PUBLIC_BASE` to your Funnel origin and run `node scripts/rotate.mjs` without `--local`. It saves `tailscale serve status` first, adds one route for the exact secret path, removes only its own old route, and checks that every other route is unchanged. `node scripts/rotate.mjs --print` prints the current URL. Read the [limits](../README.md#limits) before publishing a house to the internet.

## How it works

```
MCP client ──HTTP──▶ src/http.ts          127.0.0.1 only, secret path, Host allowlist, rate limits
                        │
                     src/server.ts        one MCP server object per request: tools, resources, prompts
                        │
        ┌───────────────┼──────────────────────┐
   src/tools.ts    src/tools-more.ts     src/intel/          briefings, anomalies, patterns, plans, ideas
        └───────────────┼──────────────────────┘
                        │  every write
                  src/actions.ts ──▶ src/safety.ts   allow / confirm / deny, confirm tokens, policy.json
                        │        └─▶ src/audit.ts    logs/writes.jsonl
                        ▼
                  src/ha/client.ts        websocket (live cache) + REST (history, logbook, automations, camera stills)
                        ▼
                  Home Assistant
```

Other files: `src/home.ts` joins entities with areas and devices and resolves names; `src/automations.ts` reads, validates, diffs, backs up and saves automation configs; `src/history.ts` summarises history and the logbook; `src/toolkit.ts` is the one tool registrar (output schema, card, strict arguments, error codes); `ui/` is the card view, bundled into `dist/card.html`; `scripts/rotate.mjs` creates or rotates the connector secret.
