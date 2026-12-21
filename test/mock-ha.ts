// A small fake Home Assistant: the websocket API (auth, states, registries, services, events, call_service) and the REST
// endpoints the server uses. Enough behaviour to exercise the real client and every tool without touching a real home.
import { createServer, type Server } from 'node:http';
import { WebSocketServer, type WebSocket } from 'ws';

export const TOKEN = 'mock-token-abcdefghijklmnopqrstuvwxyz';
type St = { entity_id: string; state: string; attributes: Record<string, any>; last_changed: string; last_updated: string };
const now = () => new Date().toISOString();
const st = (entity_id: string, state: string, attributes: Record<string, any> = {}): St => ({ entity_id, state, attributes, last_changed: now(), last_updated: now() });

export class MockHa {
  states = new Map<string, St>();
  areas = [
    { area_id: 'kitchen', name: 'Kitchen', floor_id: 'ground', aliases: [], labels: [] },
    { area_id: 'living_room', name: 'Living Room', floor_id: 'ground', aliases: ['lounge'], labels: [] },
    { area_id: 'bedroom', name: 'Bedroom', floor_id: 'upstairs', aliases: [], labels: [] },
    { area_id: 'garage', name: 'Garage', floor_id: 'ground', aliases: [], labels: [] },
  ];
  floors = [{ floor_id: 'ground', name: 'Ground Floor', level: 0, aliases: [] }, { floor_id: 'upstairs', name: 'Upstairs', level: 1, aliases: [] }];
  devices = [
    { id: 'dev_cam', name: 'Porch Camera', manufacturer: 'Acme', model: 'Cam 2', area_id: 'garage' },
    { id: 'dev_island', name: 'Island Lamp', manufacturer: 'Signify', model: 'Hue', area_id: 'kitchen' },
  ];
  entityReg: any[] = [];
  automations = new Map<string, any>();
  calls: { domain: string; service: string; data: any; target: any }[] = [];
  history: Record<string, { state: string; last_changed: string }[]> = {};
  logbook: any[] = [];
  private http: Server; private wss: WebSocketServer; private socks = new Set<WebSocket>(); private subs = new Map<WebSocket, { id: number; type?: string }[]>();
  url = '';

  constructor() {
    const add = (s: St, reg: Record<string, any> = {}) => { this.states.set(s.entity_id, s); this.entityReg.push({ entity_id: s.entity_id, name: null, original_name: s.attributes.friendly_name, device_id: null, area_id: null, disabled_by: null, hidden_by: null, entity_category: null, aliases: [], labels: [], ...reg }); };
    add(st('light.kitchen', 'off', { friendly_name: 'Kitchen', supported_color_modes: ['color_temp', 'xy'] }), { area_id: 'kitchen' });
    add(st('light.kitchen_island', 'on', { friendly_name: 'Kitchen Island', brightness: 128, color_mode: 'color_temp', color_temp_kelvin: 2900 }), { area_id: 'kitchen', device_id: 'dev_island', aliases: ['island lamp'] });
    add(st('light.kitchen_cupboards', 'off', { friendly_name: 'Kitchen Cupboards' }), { area_id: 'kitchen' });
    add(st('light.reading_lamp_1', 'off', { friendly_name: 'Reading Lamp 1' }), { area_id: 'living_room' });
    add(st('light.reading_lamp_2', 'on', { friendly_name: 'Reading Lamp 2', brightness: 200, color_mode: 'xy', xy_color: [0.45, 0.41] }), { area_id: 'living_room' });
    add(st('light.bedside', 'off', { friendly_name: 'Bedside Lamp' }), { area_id: 'bedroom' });
    add(st('switch.coffee_maker', 'off', { friendly_name: 'Coffee Maker' }), { area_id: 'kitchen' });
    add(st('switch.porch_camera_enabled', 'on', { friendly_name: 'Porch Camera enabled' }), { device_id: 'dev_cam' });
    add(st('switch.porch_detection', 'on', { friendly_name: 'Porch detection' }), { device_id: 'dev_cam' });
    add(st('camera.porch', 'idle', { friendly_name: 'Porch' }), { device_id: 'dev_cam' });
    add(st('lock.front_door', 'locked', { friendly_name: 'Front Door' }));
    add(st('cover.garage_door', 'closed', { friendly_name: 'Garage Door', device_class: 'garage' }), { area_id: 'garage' });
    add(st('cover.bedroom_blinds', 'open', { friendly_name: 'Bedroom Blinds', current_position: 100, device_class: 'blind' }), { area_id: 'bedroom' });
    add(st('alarm_control_panel.home', 'disarmed', { friendly_name: 'Home Alarm' }));
    add(st('climate.hallway', 'heat', { friendly_name: 'Hallway', temperature: 68, current_temperature: 67 }));
    add(st('media_player.living_room_speaker', 'playing', { friendly_name: 'Living Room', volume_level: 0.3, is_volume_muted: false, source: 'TV', source_list: ['TV', 'Line-in'], media_title: 'Some Show' }), { area_id: 'living_room' });
    add(st('sensor.kitchen_temperature', '70.5', { friendly_name: 'Kitchen Temperature', unit_of_measurement: '°F', device_class: 'temperature' }), { area_id: 'kitchen' });
    add(st('scene.relax_living_room', '2026-01-01T00:00:00+00:00', { friendly_name: 'Living Room Relax' }), { area_id: 'living_room' });
    add(st('script.good_night', 'off', { friendly_name: 'Lights off' }));
    add(st('automation.porch_light_at_dusk', 'on', { friendly_name: 'Porch light at dusk', id: 'porch_dusk', last_triggered: '2026-12-05T22:00:00+00:00', mode: 'single' }));
    add(st('automation.person_alert', 'on', { friendly_name: 'Person alert', id: 'person_alert', mode: 'single' }));
    add(st('person.alex', 'home', { friendly_name: 'Alex' }));
    for (let i = 1; i <= 30; i++) add(st(`light.strip_segment_${String(i).padStart(3, '0')}`, 'off', { friendly_name: `Strip Segment ${i}` }), { area_id: 'garage' });
    this.automations.set('porch_dusk', { id: 'porch_dusk', alias: 'Porch light at dusk', description: '', triggers: [{ trigger: 'sun', event: 'sunset' }], conditions: [], actions: [{ action: 'light.turn_on', target: { entity_id: 'light.reading_lamp_1' } }], mode: 'single' });
    this.automations.set('person_alert', { id: 'person_alert', alias: 'Person alert', triggers: [{ trigger: 'state', entity_id: 'camera.porch' }], conditions: [], actions: [{ action: 'notify.notify', data: { message: 'person' } }], mode: 'single' });

    this.http = createServer((req, res) => this.rest(req, res));
    this.wss = new WebSocketServer({ server: this.http, path: '/api/websocket' });
    this.wss.on('connection', (ws) => this.onSocket(ws));
  }
  async start(): Promise<string> { await new Promise<void>((r) => this.http.listen(0, '127.0.0.1', () => r())); this.url = `http://127.0.0.1:${(this.http.address() as any).port}`; return this.url; }
  async stop(): Promise<void> { for (const s of this.socks) s.terminate(); this.wss.close(); await new Promise<void>((r) => this.http.close(() => r())); }

  setState(id: string, state: string, attrs?: Record<string, any>) {
    const old = this.states.get(id);
    const next = st(id, state, { ...(old?.attributes ?? {}), ...(attrs ?? {}) });
    this.states.set(id, next);
    for (const [ws, subs] of this.subs) for (const s of subs) if (!s.type || s.type === 'state_changed') ws.send(JSON.stringify({ id: s.id, type: 'event', event: { event_type: 'state_changed', data: { entity_id: id, old_state: old ?? null, new_state: next }, time_fired: now() } }));
  }
  private services() {
    const t = { entity: {} };
    const onoff = { turn_on: { description: 'Turn on', fields: { brightness_pct: { description: 'Brightness', example: 50, selector: { number: {} } } }, target: t }, turn_off: { description: 'Turn off', fields: {}, target: t }, toggle: { description: 'Toggle', fields: {}, target: t } };
    return {
      light: onoff, switch: onoff, automation: { ...onoff, trigger: { fields: {}, target: t } }, script: { turn_on: { fields: {}, target: t } }, scene: { turn_on: { fields: {}, target: t } },
      lock: { lock: { fields: {}, target: t }, unlock: { fields: {}, target: t } }, cover: { open_cover: { fields: {}, target: t }, close_cover: { fields: {}, target: t }, set_cover_position: { fields: {}, target: t }, stop_cover: { fields: {}, target: t } },
      alarm_control_panel: { alarm_disarm: { fields: {}, target: t }, alarm_arm_away: { fields: {}, target: t }, alarm_arm_home: { fields: {}, target: t } },
      climate: { set_temperature: { fields: {}, target: t }, set_hvac_mode: { fields: {}, target: t } },
      media_player: { volume_set: { fields: {}, target: t }, media_pause: { fields: {}, target: t }, media_play: { fields: {}, target: t }, select_source: { fields: {}, target: t }, volume_mute: { fields: {}, target: t } },
      homeassistant: { restart: { fields: {} }, stop: { fields: {} }, turn_off: { fields: {}, target: t } }, shell_command: { reboot: { fields: {} } },
      todo: { add_item: { fields: { item: { description: 'Item', required: true } }, target: t }, get_items: { fields: {}, target: t, response: { optional: false } } },
    };
  }
  /** Add or replace an entity with its registry entry, e.g. addEntity('sensor.door_battery', '12', { device_class: 'battery', unit_of_measurement: '%' }, { area_id: 'garage' }). Call before setup() connects, or follow with setState() to notify. */
  addEntity(entity_id: string, state: string, attributes: Record<string, any> = {}, reg: Record<string, any> = {}): void {
    this.states.set(entity_id, st(entity_id, state, attributes));
    this.entityReg = this.entityReg.filter((e) => e.entity_id !== entity_id);
    this.entityReg.push({ entity_id, name: null, original_name: attributes.friendly_name, device_id: null, area_id: null, disabled_by: null, hidden_by: null, entity_category: null, aliases: [], labels: [], ...reg });
  }
  // ---- fixtures for the read tools and helpers added later (to-do lists, calendar, forecast, statistics, error log) ----
  todoItems: Record<string, { uid: string; summary: string; status: 'needs_action' | 'completed'; due?: string; description?: string }[]> = {
    'todo.tasks': [{ uid: 't1', summary: 'Milk', status: 'needs_action' }, { uid: 't2', summary: 'Call the plumber', status: 'needs_action', due: '2026-12-07' }, { uid: 't3', summary: 'Take out recycling', status: 'completed' }],
  };
  calendarEvents: Record<string, any[]> = {};
  forecasts: Record<string, Record<string, any[]>> = {};
  statistics: Record<string, any[]> = {};
  systemLog: any[] = [];
  errorLog = '';
  /** extra call_service behaviours a test can register: return true when handled */
  serviceHooks: ((domain: string, service: string, data: any, ids: string[]) => boolean | void)[] = [];
  private moreServices() {
    const t = { entity: {} }; const s = (fields: Record<string, any> = {}) => ({ fields, target: t });
    const onoff = { turn_on: s(), turn_off: s(), toggle: s() };
    return {
      fan: { ...onoff, set_percentage: s(), set_preset_mode: s() }, input_boolean: onoff, humidifier: { ...onoff, set_humidity: s(), set_mode: s() }, siren: onoff,
      vacuum: { start: s(), pause: s(), stop: s(), return_to_base: s(), locate: s() }, water_heater: { set_temperature: s(), set_operation_mode: s() },
      timer: { start: s({ duration: { description: 'HH:MM:SS' } }), pause: s(), cancel: s(), finish: s() },
      number: { set_value: s() }, input_number: { set_value: s() }, select: { select_option: s() }, input_select: { select_option: s() },
      input_text: { set_value: s() }, text: { set_value: s() }, input_datetime: { set_datetime: s() }, button: { press: s() }, input_button: { press: s() }, counter: { increment: s(), decrement: s(), reset: s(), set_value: s() },
      notify: { send_message: s({ message: { required: true }, title: {} }) }, tts: { speak: s({ message: { required: true }, media_player_entity_id: { required: true } }) },
      todo: { update_item: s(), remove_item: s(), remove_completed_items: s() },
      climate: { set_preset_mode: s(), set_fan_mode: s(), set_humidity: s() },
      media_player: { media_stop: s(), media_next_track: s(), media_previous_track: s(), volume_up: s(), volume_down: s(), play_media: s(), shuffle_set: s(), repeat_set: s(), join: s(), unjoin: s(), turn_on: s(), turn_off: s() },
      light: {}, switch: {},
    } as Record<string, Record<string, any>>;
  }
  private allServices() {
    const base = this.services() as Record<string, Record<string, any>>; const more = this.moreServices();
    const out: Record<string, Record<string, any>> = { ...base };
    for (const [d, svc] of Object.entries(more)) out[d] = { ...svc, ...(base[d] ?? {}) };
    return out;
  }
  private applyMore(domain: string, service: string, data: any, ids: string[]): void {
    for (const h of this.serviceHooks) if (h(domain, service, data, ids)) return;
    if (domain === 'todo') {
      const list = (this.todoItems[ids[0] ?? ''] ??= []);
      const find = (ref: string) => list.find((i) => i.uid === ref || i.summary === ref);
      if (service === 'add_item') list.push({ uid: `n${list.length + 1}`, summary: String(data.item), status: 'needs_action', ...(data.due_date ? { due: data.due_date } : {}), ...(data.description ? { description: data.description } : {}) });
      else if (service === 'update_item') { const it = find(String(data.item)); if (!it) throw Object.assign(new Error(`Unable to find to-do list item: ${data.item}`), { code: 'service_validation_error' }); if (data.status) it.status = data.status; if (data.rename) it.summary = data.rename; if (data.due_date) it.due = data.due_date; if (data.description !== undefined) it.description = data.description; }
      else if (service === 'remove_item') { for (const ref of [].concat(data.item)) { const it = find(String(ref)); if (!it) throw Object.assign(new Error(`Unable to find to-do list item: ${ref}`), { code: 'service_validation_error' }); list.splice(list.indexOf(it), 1); } }
      else return;
      for (const id of ids) if (this.states.has(id)) this.setState(id, String(list.filter((i) => i.status === 'needs_action').length));
      return;
    }
    for (const id of ids) {
      const cur = this.states.get(id); if (!cur || this.deaf.has(id)) continue;
      const d = id.split('.')[0]!;
      if (service === 'turn_on' && ['fan', 'humidifier', 'siren', 'media_player'].includes(d)) this.setState(id, 'on', d === 'fan' && data.percentage !== undefined ? { percentage: data.percentage } : {});
      else if (d === 'light' && service === 'turn_on' && (data.effect !== undefined || data.rgb_color || data.color_name)) this.setState(id, 'on', { ...(data.effect !== undefined ? { effect: data.effect } : {}), ...(data.rgb_color ? { rgb_color: data.rgb_color, color_mode: 'rgb' } : {}), ...(data.color_name ? { color_name: data.color_name } : {}) });
      else if (service === 'set_percentage') this.setState(id, data.percentage ? 'on' : 'off', { percentage: data.percentage });
      else if (service === 'set_humidity') this.setState(id, cur.state, { humidity: data.humidity });
      else if (service === 'set_preset_mode') this.setState(id, cur.state, { preset_mode: data.preset_mode });
      else if (service === 'set_fan_mode') this.setState(id, cur.state, { fan_mode: data.fan_mode });
      else if (d === 'vacuum') this.setState(id, service === 'start' ? 'cleaning' : service === 'return_to_base' ? 'returning' : service === 'pause' ? 'paused' : service === 'stop' ? 'idle' : cur.state);
      else if (d === 'timer') this.setState(id, service === 'start' ? 'active' : service === 'pause' ? 'paused' : 'idle', service === 'start' && data.duration ? { duration: data.duration } : {});
      else if (service === 'set_value') this.setState(id, String(data.value));
      else if (service === 'select_option') { if (!(cur.attributes.options ?? []).includes(data.option)) throw Object.assign(new Error(`Option ${data.option} is not valid for entity ${id}`), { code: 'service_validation_error' }); this.setState(id, data.option); }
      else if (service === 'set_datetime') this.setState(id, String(data.datetime ?? data.time ?? data.date));
      else if (service === 'press') this.setState(id, now());
      else if (d === 'counter') this.setState(id, String(service === 'increment' ? Number(cur.state) + 1 : service === 'decrement' ? Number(cur.state) - 1 : service === 'reset' ? 0 : data.value));
      else if (service === 'media_play') this.setState(id, 'playing'); else if (service === 'media_stop') this.setState(id, 'idle');
      else if (service === 'volume_mute') this.setState(id, cur.state, { is_volume_muted: data.is_volume_muted });
      else if (service === 'select_source') this.setState(id, cur.state, { source: data.source });
      else if (service === 'shuffle_set') this.setState(id, cur.state, { shuffle: data.shuffle }); else if (service === 'repeat_set') this.setState(id, cur.state, { repeat: data.repeat });
      else if (service === 'join') this.setState(id, cur.state, { group_members: [id, ...[].concat(data.group_members ?? [])] }); else if (service === 'unjoin') this.setState(id, cur.state, { group_members: [id] });
    }
  }
  /** the websocket commands added with those fixtures; returns false when the command is not one of them */
  private wsMore(ws: WebSocket, m: any, ok: (r?: unknown) => void, err: (code: string, message: string) => void): boolean {
    switch (m.type) {
      case 'todo/item/list': if (!this.states.has(m.entity_id)) err('not_found', 'Entity not found'); else ok({ items: this.todoItems[m.entity_id] ?? [] }); return true;
      case 'weather/subscribe_forecast': {
        const f = this.forecasts[m.entity_id]?.[m.forecast_type];
        if (!this.states.has(m.entity_id)) { err('invalid_entity_id', 'Weather entity not found'); return true; }
        if (!f) { err('forecast_not_supported', `The weather entity does not support forecast type: ${m.forecast_type}`); return true; }
        ok(); ws.send(JSON.stringify({ id: m.id, type: 'event', event: { type: m.forecast_type, forecast: f } })); return true;
      }
      case 'recorder/statistics_during_period': ok(Object.fromEntries((m.statistic_ids ?? []).filter((id: string) => this.statistics[id]).map((id: string) => [id, this.statistics[id]]))); return true;
      case 'system_log/list': ok(this.systemLog); return true;
      case 'config/entity_registry/update': {
        const e = this.entityReg.find((x) => x.entity_id === m.entity_id);
        if (!e) { err('not_found', 'Entity not found'); return true; }
        if (m.area_id !== undefined && m.area_id !== null && !this.areas.some((a) => a.area_id === m.area_id)) { err('invalid_info', `Area ${m.area_id} does not exist`); return true; }
        for (const k of ['name', 'area_id', 'aliases']) if (m[k] !== undefined) e[k] = m[k];
        if (m.name !== undefined) this.setState(e.entity_id, this.states.get(e.entity_id)!.state, { friendly_name: m.name ?? e.original_name });
        for (const [sock, subs] of this.subs) for (const s of subs) if (s.type === 'entity_registry_updated') sock.send(JSON.stringify({ id: s.id, type: 'event', event: { event_type: 'entity_registry_updated', data: { action: 'update', entity_id: e.entity_id }, time_fired: now() } }));
        ok({ entity_entry: e }); return true;
      }
      default: return false;
    }
  }
  private restMore(p: string, url: URL, send: (code: number, body: unknown, type?: string) => void): boolean {
    const cal = /^\/api\/calendars\/(.+)$/.exec(p);
    if (cal) {
      const evs = this.calendarEvents[cal[1]!]; if (!evs) { send(404, { message: 'Entity not found' }); return true; }
      const s = Date.parse(url.searchParams.get('start') ?? ''), e = Date.parse(url.searchParams.get('end') ?? '');
      const at = (x: any) => Date.parse(x?.dateTime ?? x?.date ?? '');
      send(200, evs.filter((ev) => !(at(ev.end) <= s) && !(at(ev.start) >= e))); return true;
    }
    if (p === '/api/error_log') { send(200, this.errorLog, 'text/plain'); return true; }
    return false;
  }
  /** entities that accept a command and never change (an offline bulb) */
  deaf = new Set<string>();
  private apply(domain: string, service: string, data: any, target: any): any {
    this.calls.push({ domain, service, data, target });
    const ids: string[] = [].concat(target?.entity_id ?? data?.entity_id ?? []);
    if (domain === 'climate' && service === 'set_temperature' && data.temperature > 90) throw Object.assign(new Error('temperature out of range'), { code: 'invalid_format' });
    this.applyMore(domain, service, data, ids);
    for (const id of ids) {
      const cur = this.states.get(id); if (!cur || this.deaf.has(id)) continue;
      const d = id.split('.')[0];
      if (service === 'turn_on' && (d === 'light')) { const a: any = {}; if (data.brightness_pct !== undefined) a.brightness = Math.round(data.brightness_pct * 2.55); if (data.brightness !== undefined) a.brightness = data.brightness; if (data.color_temp_kelvin) { a.color_temp_kelvin = data.color_temp_kelvin; a.color_mode = 'color_temp'; } if (data.xy_color) { a.xy_color = data.xy_color; a.color_mode = 'xy'; } if (a.brightness === undefined && cur.attributes.brightness === undefined) a.brightness = 255; this.setState(id, 'on', a); }
      else if (service === 'turn_on' && ['switch', 'automation', 'input_boolean'].includes(d!)) this.setState(id, 'on');
      else if (service === 'turn_off') this.setState(id, 'off', d === 'light' ? { brightness: undefined, color_mode: undefined, color_temp_kelvin: undefined, xy_color: undefined } : {});
      else if (service === 'toggle') this.setState(id, cur.state === 'on' ? 'off' : 'on');
      else if (service === 'unlock') this.setState(id, 'unlocked'); else if (service === 'lock') this.setState(id, 'locked');
      else if (service === 'open_cover') this.setState(id, 'open', { current_position: 100 }); else if (service === 'close_cover') this.setState(id, 'closed', { current_position: 0 });
      else if (service === 'set_cover_position') this.setState(id, data.position ? 'open' : 'closed', { current_position: data.position });
      else if (service === 'alarm_disarm') this.setState(id, 'disarmed'); else if (service === 'alarm_arm_away') this.setState(id, 'armed_away');
      else if (service === 'set_temperature') this.setState(id, cur.state, { temperature: data.temperature });
      else if (service === 'set_hvac_mode') this.setState(id, data.hvac_mode);
      else if (service === 'volume_set') this.setState(id, cur.state, { volume_level: data.volume_level });
      else if (service === 'media_pause') this.setState(id, 'paused');
    }
    if (domain === 'todo' && service === 'get_items') return { response: { [ids[0] ?? 'todo.tasks']: { items: [{ summary: 'Milk', status: 'needs_action' }] } } };
    return { context: { id: 'ctx' } };
  }
  private onSocket(ws: WebSocket) {
    this.socks.add(ws); this.subs.set(ws, []); let authed = false;
    ws.send(JSON.stringify({ type: 'auth_required', ha_version: '2026.11.3' }));
    ws.on('close', () => { this.socks.delete(ws); this.subs.delete(ws); });
    ws.on('message', (raw) => {
      const m = JSON.parse(String(raw));
      if (!authed) {
        if (m.type === 'auth' && m.access_token === TOKEN) { authed = true; ws.send(JSON.stringify({ type: 'auth_ok', ha_version: '2026.11.3' })); }
        else { ws.send(JSON.stringify({ type: 'auth_invalid', message: 'Invalid access token' })); ws.close(); }
        return;
      }
      const ok = (result: unknown = null) => ws.send(JSON.stringify({ id: m.id, type: 'result', success: true, result }));
      const err = (code: string, message: string) => ws.send(JSON.stringify({ id: m.id, type: 'result', success: false, error: { code, message } }));
      switch (m.type) {
        case 'supported_features': return ok();
        case 'ping': return void ws.send(JSON.stringify({ id: m.id, type: 'pong' }));
        case 'get_states': return ok([...this.states.values()]);
        case 'get_services': return ok(this.allServices());
        case 'get_config': return ok({ version: '2026.11.3', location_name: 'Test Home', time_zone: 'America/New_York', components: [] });
        case 'subscribe_events': this.subs.get(ws)!.push({ id: m.id, type: m.event_type }); return ok();
        case 'unsubscribe_events': return ok();
        case 'config/area_registry/list': return ok(this.areas);
        case 'config/floor_registry/list': return ok(this.floors);
        case 'config/device_registry/list': return ok(this.devices);
        case 'config/entity_registry/list': return ok(this.entityReg);
        case 'config/label_registry/list': return ok([]);
        case 'validate_config': {
          const bad = (m.actions ?? []).some((a: any) => a && a.action === 'bogus.service');
          return ok({ triggers: { valid: true, error: null }, conditions: { valid: true, error: null }, actions: bad ? { valid: false, error: 'Unknown action bogus.service' } : { valid: true, error: null } });
        }
        case 'call_service': { try { return ok(this.apply(m.domain, m.service, m.service_data ?? {}, m.target)); } catch (e: any) { return err(e.code ?? 'unknown_error', e.message); } }
        default: if (this.wsMore(ws, m, ok, err)) return; return err('unknown_command', `Unknown command ${m.type}`);
      }
    });
  }
  private rest(req: any, res: any) {
    const send = (code: number, body: unknown, type = 'application/json') => { const b = type === 'application/json' ? JSON.stringify(body) : (body as any); res.writeHead(code, { 'content-type': type }); res.end(b); };
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return send(401, { message: 'Unauthorized' });
    const url = new URL(req.url, 'http://x'); const p = decodeURIComponent(url.pathname);
    let body = ''; req.on('data', (c: Buffer) => (body += c)); req.on('end', () => {
      const m = /^\/api\/config\/automation\/config\/(.+)$/.exec(p);
      if (m) {
        const id = m[1]!;
        if (req.method === 'GET') return this.automations.has(id) ? send(200, this.automations.get(id)) : send(404, { message: 'Resource not found' });
        if (req.method === 'POST') { const cfg = JSON.parse(body); this.automations.set(id, cfg); const eid = `automation.${String(cfg.alias).toLowerCase().replace(/[^a-z0-9]+/g, '_')}`; if (![...this.states.values()].some((s) => s.attributes.id === id)) this.setState(eid, 'on', { friendly_name: cfg.alias, id, mode: cfg.mode }); return send(200, { result: 'ok' }); }
        if (req.method === 'DELETE') { this.automations.delete(id); for (const s of [...this.states.values()]) if (s.attributes.id === id) this.states.delete(s.entity_id); return send(200, { result: 'ok' }); }
      }
      if (p.startsWith('/api/history/period/')) { const ids = (url.searchParams.get('filter_entity_id') ?? '').split(','); return send(200, ids.map((id) => (this.history[id] ?? []).map((r, i) => (i === 0 ? { entity_id: id, ...r } : r))).filter((a) => a.length)); }
      if (p.startsWith('/api/logbook/')) return send(200, this.logbook);
      if (p.startsWith('/api/camera_proxy/')) return send(200, Buffer.from('ffd8ffe000104a46494600010100000100010000ffd9', 'hex'), 'image/jpeg');
      if (this.restMore(p, url, send)) return;
      if (p === '/api/template' && req.method === 'POST') return send(200, `rendered:${JSON.parse(body).template.length}`, 'text/plain');
      return send(404, { message: 'not found' });
    });
  }
}
