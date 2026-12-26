# Tools

39 tools. Every one returns short text and structured content with a declared output schema.

**Read**

| Tool | What it answers |
|---|---|
| `ha_brief` | What is going on, in sentences: the whole home or one room, with morning and evening flavours |
| `ha_overview` | Every device in the house or in one room, with current state |
| `ha_search` | Entity ids for a spoken name, or a list by domain, area or state |
| `ha_get_state` | The current state of one or several entities |
| `ha_list_areas` | Floors and areas, with what each holds |
| `ha_list_devices` | Physical devices with maker, model and their entities |
| `ha_history` | One entity over time, or long-term statistics in buckets |
| `ha_logbook` | What happened and who or what caused it |
| `ha_camera_snapshot` | A still image from one camera |
| `ha_weather` | Current conditions and the forecast |
| `ha_calendar` | Upcoming events from the calendars Home Assistant knows |
| `ha_recent_writes` | This server's own write log, newest first |
| `ha_show` | Any of the reads, drawn as a card for the person |

**Act**

| Tool | What it does |
|---|---|
| `ha_control` | Lights, switches, plugs and fans on or off; brightness, colour, warmth, effect |
| `ha_run` | Activate a scene or start a script the person named |
| `ha_climate` | Thermostat, humidifier, water heater |
| `ha_media` | Speakers and TVs: transport, volume, source, grouping |
| `ha_cover` | Blinds, shades, garage doors and gates |
| `ha_security` | Locks, alarm panel, siren; always two steps |
| `ha_set_value` | Numbers, selects, helpers, timers, counters, buttons |
| `ha_todo` | Read or change a to-do list |
| `ha_notify` | A push notification, or a spoken message on a speaker |
| `ha_registry_update` | Rename an entity, move it to an area, add aliases; always two steps |
| `ha_call_service` | Any other service, under the same safety rules |
| `ha_undo` | Put entities back as they were before one write |

**Routines**

| Tool | What it does |
|---|---|
| `ha_plan` | Turn an intent or explicit steps into a previewed plan; changes nothing |
| `ha_plan_run` | Run a previewed plan by id, once |
| `ha_suggest` | Scenes and routines found in repeated manual changes |

**Automations**

| Tool | What it does |
|---|---|
| `ha_list_automations` | Every automation, enabled or not, and when it last ran |
| `ha_get_automation` | One automation as YAML |
| `ha_automation_control` | Enable, disable or trigger one |
| `ha_automation_save` | Create or replace one: validation and diff first, then confirm |
| `ha_automation_delete` | Delete one: preview first, backup, then confirm |
| `ha_automation_ideas` | Automation drafts as YAML with a diff; never saves |

**Diagnostics**

| Tool | What it answers |
|---|---|
| `ha_health` | Is the server connected; unavailable entities, low batteries, pending updates |
| `ha_anomalies` | What looks wrong, ranked, with evidence and one next step |
| `ha_error_log` | Recent errors and warnings Home Assistant logged |
| `ha_list_services` | The services Home Assistant offers and their fields |
| `ha_render_template` | Evaluate a Jinja2 template (read only) |

Resources: `ha://overview`, `ha://intel/status`, `ha://intel/anomalies`, `ha://intel/room/{area_id}`, `ha://areas`, `ha://area/{area_id}`, `ha://entity/{entity_id}`, `ha://domain/{domain}`, `ha://automations`, `ha://todo`, `ha://unassigned`, `ha://writes/recent`. Entity, area, overview and intel resources notify subscribers as the home changes.

Prompts: `bedtime`, `leaving`, `arriving`, `weekly_house_check`, `good_morning`, `my_day`, `movie_time`, `whats_on`, `troubleshoot_device`, `tidy_entities`, `create_automation`.

## Cards

Clients that support MCP Apps can draw a result as a card. The client decides that from the tool list, before it has seen any result, so a single answer cannot say "not this time". This server therefore attaches the card per tool:

| `HA_MCP_CARDS` | Who draws a card |
|---|---|
| `actions` (default) | Tools that change something, plans, and `ha_show`. Plain reads draw nothing |
| `all` | Every tool |
| `none` | None |

An agent that only watches in the background can turn cards off for its own connection with `?cards=none` on the URL or the header `x-ha-mcp-cards: none`. When the person asks to see something, the agent calls `ha_show` with the read it wants. A client keeps the tool list it has, so reconnect it after changing the setting.
