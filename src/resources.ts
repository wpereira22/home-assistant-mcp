// Live state as MCP resources. Clients that open a subscriptions/listen stream get notifications/resources/updated
// when the websocket cache changes (published from main.ts through the handler's notifier).
import { ResourceTemplate, type McpServer } from '@modelcontextprotocol/server';
import { registerAppResource, RESOURCE_MIME_TYPE } from '@modelcontextprotocol/ext-apps/server';
import { recentWrites } from './audit.js';
import { automationIndex } from './automations.js';
import { CARD_URI, entityData } from './cards.js';
import type { Home } from './home.js';
import { buildOverview } from './tools.js';

export const URI = {
  overview: 'ha://overview', areas: 'ha://areas', automations: 'ha://automations', writes: 'ha://writes/recent', unassigned: 'ha://unassigned', todo: 'ha://todo',
  entity: (id: string) => `ha://entity/${id}`, area: (id: string) => `ha://area/${id}`, domain: (d: string) => `ha://domain/${d}`,
};
const json = (uri: string, data: unknown) => ({ contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(data) }] });
const one = (v: string | string[] | undefined) => decodeURIComponent(String(Array.isArray(v) ? v[0] : v ?? ''));

export function registerResources(server: McpServer, home: Home, cardHtml: string): void {
  const ha = home.ha;
  server.registerResource('overview', URI.overview, { title: 'Home overview', description: 'Whole-home summary: lights on per area, media, climate, people. Updates as the home changes.', mimeType: 'application/json' },
    async (uri) => { const o = buildOverview(home); return json(uri.href, { text: o.text, ...o.data }); });
  server.registerResource('areas', URI.areas, { title: 'Areas', description: 'Floors and areas with ids.', mimeType: 'application/json' },
    async (uri) => json(uri.href, { floors: [...ha.floors.values()], areas: [...ha.areas.values()].map((a) => ({ area_id: a.area_id, name: a.name, floor_id: a.floor_id ?? null, aliases: a.aliases ?? [] })) }));
  server.registerResource('automations', URI.automations, { title: 'Automations', description: 'Automations with enabled state and last run.', mimeType: 'application/json' },
    async (uri) => json(uri.href, { automations: automationIndex(ha) }));
  server.registerResource('recent-writes', URI.writes, { title: 'Recent writes', description: 'Audit trail of the latest writes made through this server.', mimeType: 'application/json' },
    async (uri) => json(uri.href, { writes: recentWrites(30) }));

  server.registerResource('unassigned', URI.unassigned, { title: 'Entities without an area', description: 'Entities that are in no area yet, by domain, for housekeeping with ha_registry_update.', mimeType: 'application/json' },
    async (uri) => { const list = home.unassigned().filter((v) => !v.category); const by: Record<string, { entity_id: string; name: string; state: string }[]> = {}; for (const v of list) (by[v.domain] ??= []).push({ entity_id: v.entity_id, name: v.name, state: v.state }); return json(uri.href, { count: list.length, by_domain: by }); });
  server.registerResource('todo', URI.todo, { title: 'To-do lists', description: 'Every to-do list with its open items (the same data ha_todo reads).', mimeType: 'application/json' },
    async (uri) => {
      const lists = [];
      for (const v of home.all({ domain: 'todo' })) {
        let items: unknown[] = [];
        try { const r = await ha.ws<{ items?: any[] }>({ type: 'todo/item/list', entity_id: v.entity_id }); items = (r?.items ?? []).filter((i) => i.status !== 'completed').map((i) => ({ summary: i.summary, due: i.due ?? null, uid: i.uid })); } catch { /* an unavailable list reads as empty */ }
        lists.push({ entity_id: v.entity_id, name: v.name, open: items.length, items });
      }
      return json(uri.href, { lists });
    });

  server.registerResource('entity', new ResourceTemplate('ha://entity/{entity_id}', {
    list: undefined,
    complete: { entity_id: (value) => home.search(value, { limit: 20 }).map((c) => c.entity_id) },
  }), { title: 'Entity state', description: 'Live state and attributes of one entity, e.g. ha://entity/light.kitchen. Subscribable.', mimeType: 'application/json' },
  async (uri, vars) => {
    const v = home.view(one(vars.entity_id as any)); if (!v) throw new Error(`unknown entity ${one(vars.entity_id as any)}`);
    return json(uri.href, entityData(v, true));
  });
  server.registerResource('area', new ResourceTemplate('ha://area/{area_id}', {
    list: async () => ({ resources: [...ha.areas.values()].map((a) => ({ uri: URI.area(a.area_id), name: `area-${a.area_id}`, title: a.name, mimeType: 'application/json' })) }),
    complete: { area_id: (value) => [...ha.areas.keys()].filter((k) => k.startsWith(value)).slice(0, 30) },
  }), { title: 'Area state', description: 'Every entity in one area with its live state. Subscribable.', mimeType: 'application/json' },
  async (uri, vars) => {
    const a = ha.areas.get(one(vars.area_id as any)); if (!a) throw new Error(`unknown area ${one(vars.area_id as any)}`);
    return json(uri.href, { area_id: a.area_id, name: a.name, entities: home.all({ area_id: a.area_id }).filter((v) => !v.category).map((v) => entityData(v)) });
  });
  server.registerResource('domain', new ResourceTemplate('ha://domain/{domain}', {
    list: async () => ({ resources: ['light', 'switch', 'media_player', 'climate', 'cover', 'lock', 'camera', 'scene', 'script', 'person'].filter((d) => home.all({ domain: d }).length).map((d) => ({ uri: URI.domain(d), name: `domain-${d}`, title: `All ${d} entities`, mimeType: 'application/json' })) }),
  }), { title: 'Domain state', description: 'Every entity of one domain with its live state, e.g. ha://domain/light.', mimeType: 'application/json' },
  async (uri, vars) => json(uri.href, { domain: one(vars.domain as any), entities: home.all({ domain: one(vars.domain as any) }).filter((v) => !v.category).map((v) => entityData(v)) }));

  registerAppResource(server, 'Home card', CARD_URI, { description: 'Card view for Home Assistant tool results (MCP Apps).' },
    async () => ({ contents: [{ uri: CARD_URI, mimeType: RESOURCE_MIME_TYPE, text: cardHtml, _meta: { ui: { prefersBorder: true } } }] }));
}
