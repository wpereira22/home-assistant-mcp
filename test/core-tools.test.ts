// The tools added for what agents used to do through ha_call_service: to-do lists, calendar, weather, helpers and timers,
// the error log, statistics. Everything runs against the mock Home Assistant.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { harness } from './core-harness.js';

let h: Awaited<ReturnType<typeof harness>>;
const audit = () => readFileSync(h.auditFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
const now = Date.now();

beforeAll(async () => {
  h = await harness((m) => {
    m.addEntity('todo.tasks', '2', { friendly_name: 'Tasks', supported_features: 127 });
    m.addEntity('todo.groceries', '0', { friendly_name: 'Groceries', supported_features: 15 });
    m.todoItems['todo.groceries'] = [];
    m.addEntity('calendar.alex', 'off', { friendly_name: 'Alex' });
    m.calendarEvents['calendar.alex'] = [
      { summary: 'Bin collection', start: { date: new Date(now + 2 * 86400_000).toISOString().slice(0, 10) }, end: { date: new Date(now + 3 * 86400_000).toISOString().slice(0, 10) }, description: 'Put out the night before.' },
      { summary: 'Dentist', start: { dateTime: new Date(now + 3600_000).toISOString() }, end: { dateTime: new Date(now + 2 * 3600_000).toISOString() }, location: 'Main St' },
      { summary: 'Far away', start: { dateTime: new Date(now + 40 * 86400_000).toISOString() }, end: { dateTime: new Date(now + 40 * 86400_000 + 3600_000).toISOString() } },
    ];
    m.addEntity('weather.example_home', 'partlycloudy', { friendly_name: 'Home', temperature: 40, temperature_unit: '°F', humidity: 79, wind_speed: 9.6, wind_speed_unit: 'mph', precipitation_unit: 'in', supported_features: 3 });
    m.forecasts['weather.example_home'] = {
      daily: Array.from({ length: 6 }, (_, i) => ({ datetime: new Date(now + i * 86400_000).toISOString(), condition: i === 1 ? 'snowy' : 'sunny', temperature: 40 + i, templow: 28 + i, precipitation: i === 1 ? 0.3 : 0, precipitation_probability: i === 1 ? 80 : 0 })),
      hourly: Array.from({ length: 30 }, (_, i) => ({ datetime: new Date(now + i * 3600_000).toISOString(), condition: 'cloudy', temperature: 38 + (i % 5) })),
    };
    m.addEntity('input_number.announce_volume', '0.35', { friendly_name: 'Announce Volume', min: 0, max: 1, step: 0.05 });
    m.addEntity('input_select.den_mode', 'Empty', { friendly_name: 'Den Mode', options: ['Empty', 'Passing through', 'Settled', 'Watching TV', 'Resting'] });
    m.addEntity('input_boolean.bins_are_out', 'off', { friendly_name: 'Bins are out' });
    m.addEntity('input_text.note', 'hi', { friendly_name: 'Fridge note', min: 0, max: 20 });
    m.addEntity('input_datetime.wake', '07:00:00', { friendly_name: 'Wake time', has_date: false, has_time: true });
    m.addEntity('timer.kitchen_override', 'idle', { friendly_name: 'Kitchen Override', duration: '0:45:00' });
    m.addEntity('counter.visitors', '3', { friendly_name: 'Visitors', minimum: 0, maximum: 10 });
    m.addEntity('button.tv_favorite_current_song', 'unknown', { friendly_name: 'Favorite current song' });
    m.addEntity('button.router_restart', 'unknown', { friendly_name: 'Router Restart' });
    m.addEntity('number.doorbell_volume', '100', { friendly_name: 'Doorbell Camera Volume', min: 0, max: 100, step: 1 });
    m.addEntity('number.dryer_delayed_start', 'unavailable', { friendly_name: 'Dryer Delayed start', min: 0, max: 19, step: 1 });
    m.addEntity('sensor.energy_total', '120.5', { friendly_name: 'Energy total', unit_of_measurement: 'kWh', device_class: 'energy', state_class: 'total_increasing' });
    m.statistics['sensor.kitchen_temperature'] = Array.from({ length: 5 }, (_, i) => ({ start: now - (5 - i) * 86400_000, end: now - (4 - i) * 86400_000, mean: 68 + i, min: 66 + i, max: 71 + i }));
    m.statistics['sensor.energy_total'] = Array.from({ length: 3 }, (_, i) => ({ start: now - (3 - i) * 86400_000, end: now - (2 - i) * 86400_000, change: 4 + i }));
    m.systemLog = [
      { name: 'homeassistant.components.sonos.speaker', message: ['No response from Kitchen speaker at http://admin:hunter2@speaker.example/status?token=abcdef1234567890abcdef1234567890abcdef1234'], level: 'ERROR', source: ['components/sonos/speaker.py', 512], timestamp: now / 1000 - 60, count: 4, first_occurred: now / 1000 - 3600, exception: 'Traceback (most recent call last):\n  File "x.py", line 1' },
      { name: 'custom_components.reolink.host', message: ['Camera took longer than expected'], level: 'WARNING', source: ['custom_components/reolink/host.py', 20], timestamp: now / 1000 - 600, count: 1 },
    ];
  });
});
afterAll(async () => { await h.close(); });

describe('tool surface', () => {
  it('registers the new tools next to the old ones, each with a description that says when to use it and gives an example', async () => {
    const { tools } = await h.client.listTools();
    const names = tools.map((x) => x.name);
    for (const n of ['ha_todo', 'ha_calendar', 'ha_weather', 'ha_set_value', 'ha_error_log', 'ha_registry_update', 'ha_notify', 'ha_control', 'ha_overview', 'ha_call_service']) expect(names).toContain(n);
    expect(names.length).toBeLessThanOrEqual(36);
    for (const x of tools) {
      expect(x.description!.length, `${x.name} description`).toBeGreaterThan(60);
      expect(x.description!.length, `${x.name} description is tight`).toBeLessThan(1300);
      expect(x.description, `${x.name} has an example`).toMatch(/Examples?:/);
      expect(!!(x as any)._meta?.ui?.resourceUri, `${x.name} draws a card`).toBe(!x.annotations!.readOnlyHint && x.name !== 'ha_todo');
    }
    const ro = (n: string) => tools.find((x) => x.name === n)!.annotations!;
    for (const n of ['ha_calendar', 'ha_weather', 'ha_error_log', 'ha_overview', 'ha_history']) expect(ro(n).readOnlyHint, n).toBe(true);
    for (const n of ['ha_todo', 'ha_set_value', 'ha_registry_update', 'ha_notify', 'ha_control']) expect(ro(n).readOnlyHint, n).toBe(false);
    expect(ro('ha_notify').idempotentHint).toBe(false);
    expect(ro('ha_call_service').destructiveHint).toBe(true);
  });
});

describe('ha_todo', () => {
  it('reads the Tasks list by default, open items first, as a to-do card', async () => {
    const r = await h.call('ha_todo');
    expect(r.isError).toBe(false);
    expect(r.text).toMatch(/Tasks \(todo\.tasks\): 2 open, 1 done/);
    expect(r.text).toContain('[ ] Milk'); expect(r.text).toContain('due 2026-12-07'); expect(r.text).not.toContain('Take out recycling');
    expect(r.card).toMatchObject({ kind: 'todo', title: 'Tasks' });
    expect(r.card!.rows[0]).toMatchObject({ label: 'Milk', group: 'Open', todo: { list: 'todo.tasks', item: 't1', done: false } });
    const all = await h.call('ha_todo', { include_completed: true });
    expect(all.text).toContain('[x] Take out recycling');
    expect(h.mock.calls.filter((c) => c.domain === 'todo')).toEqual([]); // reading is not a service call
  });
  it('adds, completes by partial text, reopens and removes through the audited write path', async () => {
    const add = await h.call('ha_todo', { action: 'add', item: 'Buy salt', due: '2026-12-08' });
    expect(add.text).toMatch(/^Added "Buy salt"\. Tasks/); expect(add.text).toContain('[ ] Buy salt (due 2026-12-08)');
    expect(h.mock.calls.at(-1)).toMatchObject({ domain: 'todo', service: 'add_item', data: { item: 'Buy salt', due_date: '2026-12-08' }, target: { entity_id: ['todo.tasks'] } });
    const done = await h.call('ha_todo', { action: 'complete', item: 'plumber' });
    expect(done.text).toMatch(/^Completed "plumber"/); expect(h.mock.calls.at(-1)!.data).toEqual({ item: 't2', status: 'completed' });
    expect(h.mock.todoItems['todo.tasks']!.find((i) => i.uid === 't2')!.status).toBe('completed');
    const again = await h.call('ha_todo', { action: 'complete', item: 'Call the plumber' });
    expect(again.isError).toBe(true); expect(again.sc.error_code).toBe('invalid_argument'); expect(again.text).toMatch(/already done/);
    await h.call('ha_todo', { action: 'reopen', item: 'call the plumber' });
    expect(h.mock.todoItems['todo.tasks']!.find((i) => i.uid === 't2')!.status).toBe('needs_action');
    const rm = await h.call('ha_todo', { action: 'remove', item: 'Buy salt' });
    expect(rm.text).toMatch(/^Removed/); expect(h.mock.todoItems['todo.tasks']!.some((i) => i.summary === 'Buy salt')).toBe(false);
    expect(audit().filter((w) => w.tool === 'ha_todo' && w.result === 'ok').length).toBe(4);
  });
  it('refuses to guess between items, and says what is on the list', async () => {
    h.mock.todoItems['todo.tasks']!.push({ uid: 'x1', summary: 'Call mom', status: 'needs_action' });
    const r = await h.call('ha_todo', { action: 'complete', item: 'call' });
    expect(r.isError).toBe(true); expect(r.sc.error_code).toBe('ambiguous_entity'); expect(r.sc.valid_options).toEqual(expect.arrayContaining(['Call the plumber', 'Call mom']));
    const none = await h.call('ha_todo', { action: 'complete', item: 'walk the dragon' });
    expect(none.sc.error_code).toBe('not_found'); expect(none.text).toMatch(/Items: "Milk"/);
    const miss = await h.call('ha_todo', { action: 'add' });
    expect(miss.sc.error_code).toBe('invalid_argument');
  });
  it('checks what the list supports before calling Home Assistant', async () => {
    const before = h.mock.calls.length;
    const r = await h.call('ha_todo', { list: 'groceries', action: 'add', item: 'Eggs', due: '2026-12-09' });
    expect(r.sc.error_code).toBe('unsupported'); expect(r.text).toMatch(/does not support due dates/); expect(h.mock.calls.length).toBe(before);
    const bad = await h.call('ha_todo', { action: 'add', item: 'x', due: 'next tuesday' });
    expect(bad.sc.error_code).toBe('invalid_argument');
    const ok = await h.call('ha_todo', { list: 'groceries', action: 'add', item: ['Eggs', 'Butter'] });
    expect(ok.text).toMatch(/Groceries \(todo\.groceries\): 2 open/);
    const nolist = await h.call('ha_todo', { list: 'groceries for the moon' });
    expect(nolist.isError).toBe(true); expect(nolist.sc.valid_options).toEqual(expect.arrayContaining(['Tasks', 'Groceries']));
  });
  it('dry_run previews without writing', async () => {
    const before = h.mock.calls.length;
    const r = await h.call('ha_todo', { action: 'add', item: 'Never added', dry_run: true });
    expect(r.sc.status).toBe('preview'); expect(h.mock.calls.length).toBe(before);
  });
});

describe('ha_calendar', () => {
  it('lists events in time order for the window, grouped by day', async () => {
    const r = await h.call('ha_calendar');
    expect(r.isError).toBe(false); expect(r.sc.count).toBe(2);
    expect(r.sc.events.map((e: any) => e.summary)).toEqual(['Dentist', 'Bin collection']);
    expect(r.text).toMatch(/all day \| Bin collection/); expect(r.text).toMatch(/Dentist @ Main St/);
    expect(r.card).toMatchObject({ kind: 'calendar' }); expect(r.card!.rows[1].group).toBeTruthy();
  });
  it('filters by words, widens with days, and has a clear empty state', async () => {
    expect((await h.call('ha_calendar', { query: 'bin' })).sc.count).toBe(1);
    expect((await h.call('ha_calendar', { days: 60 })).sc.count).toBe(3);
    const none = await h.call('ha_calendar', { query: 'unicorn' });
    expect(none.isError).toBe(false); expect(none.sc.count).toBe(0); expect(none.card!.empty).toMatch(/Nothing scheduled/);
    const bad = await h.call('ha_calendar', { start: 'whenever' });
    expect(bad.sc.error_code).toBe('invalid_argument');
  });
});

describe('ha_weather', () => {
  it('gives current conditions and the daily forecast', async () => {
    const r = await h.call('ha_weather');
    expect(r.text).toMatch(/Home now: partly cloudy, 40°F, humidity 79%/);
    expect(r.sc.forecast.length).toBe(6); expect(r.sc.forecast[1]).toMatchObject({ condition: 'snow', high: 41, low: 29, precipitation_probability: 80 });
    expect(r.text).toMatch(/41° \/ 29° \| snow \| 80% chance, 0\.3 in/);
    expect(r.card).toMatchObject({ kind: 'weather' }); expect(r.card!.stats[0]).toMatchObject({ label: 'Now', value: '40°F' });
    expect(h.mock.calls.some((c) => c.domain === 'weather')).toBe(false);
  });
  it('hourly defaults to 12 steps; a type the entity lacks lists the ones it has', async () => {
    const hr = await h.call('ha_weather', { type: 'hourly' });
    expect(hr.sc.forecast.length).toBe(12);
    expect((await h.call('ha_weather', { type: 'hourly', count: 24 })).sc.forecast.length).toBe(24);
    const no = await h.call('ha_weather', { type: 'twice_daily' });
    expect(no.isError).toBe(true); expect(no.sc.error_code).toBe('invalid_option'); expect(no.sc.valid_options).toEqual(['daily', 'hourly']);
  });
});

describe('ha_set_value', () => {
  it('sets a number after checking range and step', async () => {
    const r = await h.call('ha_set_value', { entity: 'announce volume', value: 0.52 });
    expect(r.sc.status).toBe('done'); expect(h.mock.calls.at(-1)).toMatchObject({ domain: 'input_number', service: 'set_value', data: { value: 0.5 } });
    const before = h.mock.calls.length;
    const hi = await h.call('ha_set_value', { entity: 'Announce Volume', value: 3 });
    expect(hi.isError).toBe(true); expect(hi.sc.error_code).toBe('out_of_range'); expect(hi.sc).toMatchObject({ min: 0, max: 1, step: 0.05 }); expect(hi.text).toMatch(/0 to 1/);
    const nan = await h.call('ha_set_value', { entity: 'announce volume', value: 'loud' });
    expect(nan.sc.error_code).toBe('invalid_argument'); expect(h.mock.calls.length).toBe(before);
  });
  it('matches a select option loosely, and lists the options when nothing fits', async () => {
    const r = await h.call('ha_set_value', { entity: 'den mode', value: 'watching tv' });
    expect(r.sc.status).toBe('done'); expect(h.mock.calls.at(-1)!.data).toEqual({ option: 'Watching TV' }); expect(r.text).toMatch(/Empty → Watching TV/);
    const bad = await h.call('ha_set_value', { entity: 'den mode', value: 'Dancing' });
    expect(bad.sc.error_code).toBe('invalid_option'); expect(bad.sc.valid_options).toContain('Settled'); expect(bad.card).toMatchObject({ kind: 'error', error_code: 'invalid_option' }); expect(bad.card!.chips).toContain('Resting');
    const none = await h.call('ha_set_value', { entity: 'den mode' });
    expect(none.sc.error_code).toBe('invalid_argument'); expect(none.sc.valid_options.length).toBe(5);
  });
  it('handles yes/no helpers, text, time, counters and timers', async () => {
    await h.call('ha_set_value', { entity: 'bins are out', value: true });
    expect(h.mock.states.get('input_boolean.bins_are_out')!.state).toBe('on');
    expect((await h.call('ha_set_value', { entity: 'fridge note', value: 'x'.repeat(30) })).sc.error_code).toBe('out_of_range');
    await h.call('ha_set_value', { entity: 'wake time', value: '6:30' });
    expect(h.mock.calls.at(-1)!.data).toEqual({ time: '6:30:00' });
    expect((await h.call('ha_set_value', { entity: 'wake time', value: '2026-12-08' })).sc.error_code).toBe('invalid_argument');
    await h.call('ha_set_value', { entity: 'visitors', action: 'increment' });
    expect(h.mock.states.get('counter.visitors')!.state).toBe('4');
    expect((await h.call('ha_set_value', { entity: 'visitors', value: 99 })).sc.error_code).toBe('out_of_range');
    const idle = await h.call('ha_set_value', { entity: 'kitchen override', action: 'cancel' });
    expect(idle.sc.error_code).toBe('invalid_argument'); expect(idle.text).toMatch(/not running/);
    const start = await h.call('ha_set_value', { entity: 'kitchen override', action: 'start', value: '10m' });
    expect(start.sc.status).toBe('done'); expect(h.mock.calls.at(-1)).toMatchObject({ domain: 'timer', service: 'start', data: { duration: '0:10:00' } }); expect(start.text).toMatch(/idle → active/);
    expect((await h.call('ha_set_value', { entity: 'kitchen override', action: 'start', value: 'a while' })).sc.error_code).toBe('invalid_argument');
  });
  it('presses a plain button, but a restart button and camera settings only preview', async () => {
    const ok = await h.call('ha_set_value', { entity: 'favorite current song' });
    expect(ok.sc.status).toBe('done'); expect(ok.text).toMatch(/Pressed Favorite current song/); expect(h.mock.calls.at(-1)).toMatchObject({ domain: 'button', service: 'press' });
    const before = h.mock.calls.length;
    const restart = await h.call('ha_set_value', { entity: 'router restart' });
    expect(restart.sc.status).toBe('needs_confirmation'); expect(restart.sc.error_code).toBe('needs_confirmation'); expect(restart.text).toMatch(/restarts, resets or operates a door/); expect(restart.card).toMatchObject({ kind: 'confirm' });
    const cam = await h.call('ha_set_value', { entity: 'number.doorbell_volume', value: 10 });
    expect(cam.sc.status).toBe('needs_confirmation'); expect(h.mock.calls.length).toBe(before);
    const wrongToken = await h.call('ha_set_value', { entity: 'router restart', confirm: true, confirm_token: restart.sc.confirm_token.replace(/.$/, (c: string) => (c === 'x' ? 'y' : 'x')) });
    expect(wrongToken.isError).toBe(true); expect(wrongToken.sc.error_code).toBe('confirm_token_invalid'); expect(h.mock.calls.length).toBe(before);
    const yes = await h.call('ha_set_value', { entity: 'router restart', confirm: true, confirm_token: restart.sc.confirm_token });
    expect(yes.sc.status).toBe('done'); expect(h.mock.calls.length).toBe(before + 1);
  });
  it('explains an offline entity and a wrong kind of entity', async () => {
    const off = await h.call('ha_set_value', { entity: 'dryer delayed start', value: 2 });
    expect(off.sc.error_code).toBe('entity_unavailable'); expect(off.text).toMatch(/offline/);
    const light = await h.call('ha_set_value', { entity: 'light.kitchen_island', value: 5 });
    expect(light.isError).toBe(true); expect(light.sc.error_code).toBe('wrong_domain'); expect(light.text).toMatch(/use ha_control/);
    const byName = await h.call('ha_set_value', { entity: 'kitchen island', value: 5 });
    expect(byName.isError).toBe(true); expect(byName.sc.error_code).toBe('entity_not_found');
  });
});

describe('ha_error_log', () => {
  it('lists errors and warnings newest first, without tracebacks or secrets', async () => {
    const r = await h.call('ha_error_log');
    expect(r.text).toMatch(/^1 error and 1 warning/);
    expect(r.sc.entries[0]).toMatchObject({ level: 'ERROR', integration: 'sonos', count: 4, has_traceback: true });
    expect(r.text).not.toMatch(/hunter2|abcdef1234567890|Traceback/); expect(r.text).toContain('[redacted]');
    expect(r.card).toMatchObject({ kind: 'timeline', tone: 'warn' }); expect(r.card!.timeline.length).toBe(2);
    expect((await h.call('ha_error_log', { query: 'reolink' })).sc.count).toBe(1);
    expect((await h.call('ha_error_log', { level: 'error' })).sc.entries.every((e: any) => e.level === 'ERROR')).toBe(true);
    const none = await h.call('ha_error_log', { query: 'zigbee' });
    expect(none.isError).toBe(false); expect(none.text).toMatch(/^No errors or warnings mentioning "zigbee"/);
  });
});

describe('ha_history with period', () => {
  it('returns long-term statistics per bucket, and says which entities have none', async () => {
    const r = await h.call('ha_history', { entity: 'sensor.kitchen_temperature', period: 'day', start: '7d' });
    expect(r.isError).toBe(false); expect(r.sc.period).toBe('day');
    expect(r.sc.statistics[0]).toMatchObject({ entity_id: 'sensor.kitchen_temperature', kind: 'measurement', mean: 70, min: 66, max: 75 });
    expect(r.card!.spark[0].points.length).toBe(5); expect(r.card!.stats[0]).toMatchObject({ label: 'Mean', value: '70' });
    const e = await h.call('ha_history', { entity: 'sensor.energy_total', period: 'day', start: '7d' });
    expect(e.sc.statistics[0]).toMatchObject({ kind: 'total', total: 15 });
    const none = await h.call('ha_history', { entity: 'light.kitchen_island', period: 'day' });
    expect(none.isError).toBe(true); expect(none.sc.error_code).toBe('unsupported'); expect(none.text).toMatch(/without "period"/);
    const big = await h.call('ha_history', { entity: 'sensor.kitchen_temperature', period: 'hour', start: '60d' });
    expect(big.sc.error_code).toBe('window_too_large');
    const plain = await h.call('ha_history', { entity: 'sensor.kitchen_temperature', start: '90d' });
    expect(plain.sc.error_code).toBe('window_too_large'); expect(plain.text).toMatch(/period "day"/);
  });
});

describe('resources and prompts for the new tools', () => {
  it('serves ha://todo and ha://unassigned', async () => {
    const todo = JSON.parse(((await h.client.readResource({ uri: 'ha://todo' })).contents[0] as any).text);
    expect(todo.lists.find((l: any) => l.entity_id === 'todo.tasks').items.map((i: any) => i.summary)).toContain('Milk');
    const un = JSON.parse(((await h.client.readResource({ uri: 'ha://unassigned' })).contents[0] as any).text);
    expect(un.count).toBeGreaterThan(0); expect(un.by_domain.lock.map((e: any) => e.entity_id)).toContain('lock.front_door');
  });
  it('offers the my_day and tidy_entities prompts', async () => {
    const { prompts } = await h.client.listPrompts();
    expect(prompts.map((p) => p.name)).toEqual(expect.arrayContaining(['my_day', 'tidy_entities', 'good_morning']));
    const p = await h.client.getPrompt({ name: 'tidy_entities', arguments: { domain: 'light' } });
    expect((p.messages[0]!.content as any).text).toMatch(/ha_registry_update WITHOUT confirm/);
  });
});
