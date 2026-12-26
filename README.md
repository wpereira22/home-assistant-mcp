# home-assistant-mcp

An MCP server that lets an AI agent see and run a house through Home Assistant. The agent can switch the lights off. It can't unlock the front door in one step: the server first makes it show what would happen and ask a person.

![Cards drawn by the server for a made-up house: a front door unlock waiting for a yes, a light turned off, and a room with its lights and speaker](docs/screenshot.png)

*Real cards from the server, showing the made-up house its tests use.*

It was built for one real house and is used through Claude.

## What it does

- **Live state.** One connection keeps every state, area and device in memory, so reads are quick and current.
- **Names as people say them.** "kitchen lights", "upstairs lights except the bedroom". When two things match equally, it lists them and changes nothing.
- **Asks before risky things.** Locks, garage doors, alarms, cameras and changes to more than 25 things are previewed first.
- **A log with undo.** Every change is written down, and `ha_undo` puts most things back.
- **Routines.** "I'm heading to bed" becomes a plan you can read before it runs.
- **Habits.** Changes you keep making by hand become drafts for scenes and automations. Nothing is saved without a yes.

There are 39 tools, listed in [docs/TOOLS.md](docs/TOOLS.md).

## How a yes works

```mermaid
sequenceDiagram
    participant P as Person
    participant A as Agent
    participant S as This server
    participant H as Home Assistant
    A->>S: open the garage door
    S->>S: classify: garage door, so confirm
    S-->>A: needs_confirmation, what would happen, one-time token
    A->>P: The garage door is closed. Open it?
    P->>A: Yes
    A->>S: the identical call, confirm and token
    S->>S: same action? same reasons? unused? under 5 minutes?
    S->>H: open the garage door
    H-->>S: opening
    S-->>A: closed → open, write id for undo
```

The token only fits the action that was previewed. Change the door, the direction or a setting and it is refused. The weak spot is stated plainly under [Limits](#limits): the server cannot check that the agent really asked.

The exact rules, including what is refused outright and what undo can't restore, are in [docs/SAFETY.md](docs/SAFETY.md).

## Limits

- **The server can't check that the agent really asked.** The token goes back to the same agent that is told to ask. That stops accidents, not an agent that lies. Approval on a phone would be the real fix, and isn't built.
- **Scripts are opaque.** A script that unlocks a door and is called "Evening helper" runs without a question. Put it in `confirm_entities` in `policy.json`.
- **Some risk is judged by name.** An oddly named lock switch can be missed. Add it to `confirm_entities` too.
- **The address is the password.** There is no other sign-in. Think hard before you publish a house to the internet.
- **Tried on one house only,** on one Mac, with Home Assistant 2026.11. This cleaned-up copy has passed its tests but hasn't been connected to a real Home Assistant.
- Shrinking large camera pictures works only on a Mac. A restart forgets pending plans and confirmations.
- No delays or schedules, music catalogue search, new calendar events or live video.
- The author's personal add-ons, such as smart-glasses alerts, were left out.

## Run it

You need Node 22 or newer and a Home Assistant long-lived access token.

```bash
npm install
npm run build
mkdir -p ~/.config/ha-mcp && cp config/ha-mcp.env.example ~/.config/ha-mcp/ha-mcp.env   # then edit it
node scripts/rotate.mjs --local   # makes the secret address and prints it
npm start
claude mcp add --transport http home-assistant "http://127.0.0.1:8821/ha/<secret>/mcp"
```

[docs/RUNNING.md](docs/RUNNING.md) covers where to put the token, other clients, remote access and how the code is laid out.

## Tests

```bash
npm test
```

313 tests in 18 files run against a small fake Home Assistant with a made-up house. They passed on a Mac with Node 25 after a normal `npm install`. They never touch a real Home Assistant.

## Licence and credits

[MIT](LICENSE).

Built on:

- [Model Context Protocol TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk) (`@modelcontextprotocol/server`, `node`, `client`; Apache-2.0) and `@modelcontextprotocol/ext-apps` (MIT)
- [home-assistant-js-websocket](https://github.com/home-assistant/home-assistant-js-websocket) (Apache-2.0)
- [Fuse.js](https://github.com/krisk/Fuse) (Apache-2.0), [yaml](https://github.com/eemeli/yaml) (ISC), [diff](https://github.com/kpdecker/jsdiff) (BSD-3-Clause), [zod](https://github.com/colinhacks/zod) (MIT)
- Development: TypeScript (Apache-2.0), esbuild (MIT), Vitest (MIT), ws (MIT)

Home Assistant is a project of the Open Home Foundation. This server is not affiliated with it. Existing servers looked at before building this one: Home Assistant's own `mcp_server` integration, `homeassistant-ai/ha-mcp`, `voska/hass-mcp` and `tevonsb/homeassistant-mcp`.
