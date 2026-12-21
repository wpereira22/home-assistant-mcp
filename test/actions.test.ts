import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { setup, sleep } from './helpers.js';
import { executeAction, matchesSnapshot, restorePlan, snapshotOf } from '../src/actions.js';
import { findWrite, recentWrites } from '../src/audit.js';
import { getHistory, getLogbook, parseWhen } from '../src/history.js';

let t: Awaited<ReturnType<typeof setup>>;
beforeAll(async () => { t = await setup(); });
afterAll(async () => { await t.teardown(); });
const v = (id: string) => t.home.view(id)!;
const lines = () => readFileSync(t.auditFile, 'utf8').trimEnd().split('\n').map((l) => JSON.parse(l));

describe('write path', () => {
  it('turns a light on, reports before → after and logs it', async () => {
    const r = await executeAction(t.home, { tool: 'test', domain: 'light', service: 'turn_on', entities: [v('light.bedside')], data: { brightness_pct: 40 }, settleMs: 600 });
    expect(r.status).toBe('done');
    expect(r.changes[0]).toMatchObject({ entity_id: 'light.bedside', before: 'off', after: 'on 40%', changed: true });
    expect(t.mock.calls.at(-1)).toMatchObject({ domain: 'light', service: 'turn_on', target: { entity_id: ['light.bedside'] } });
    const rec = findWrite(r.write_id!)!;
    expect(rec).toMatchObject({ result: 'ok', action: 'light.turn_on', entities: ['light.bedside'], tool: 'test' });
    expect((rec.before as any)['light.bedside'].state).toBe('off');
    expect((rec.after as any)['light.bedside']).toMatchObject({ state: 'on', brightness: 102 });
  });

  it('dry_run changes nothing and says so', async () => {
    const n = t.mock.calls.length;
    const r = await executeAction(t.home, { tool: 'test', domain: 'switch', service: 'turn_on', entities: [v('switch.coffee_maker')], dry_run: true });
    expect(r.status).toBe('preview'); expect(t.mock.calls.length).toBe(n);
    expect(t.ha.states.get('switch.coffee_maker')!.state).toBe('off');
  });

  it('never unlocks on the first call; confirm=true with the token does it', async () => {
    const n = t.mock.calls.length;
    const first = await executeAction(t.home, { tool: 'test', domain: 'lock', service: 'unlock', entities: [v('lock.front_door')] });
    expect(first.status).toBe('needs_confirmation'); expect(first.confirm_token).toBeTruthy(); expect(t.mock.calls.length).toBe(n);
    expect(t.ha.states.get('lock.front_door')!.state).toBe('locked');
    const bare = await executeAction(t.home, { tool: 'test', domain: 'lock', service: 'unlock', entities: [v('lock.front_door')], confirm: true });
    expect(bare.status).toBe('blocked'); expect(t.mock.calls.length).toBe(n);
    const wrong = await executeAction(t.home, { tool: 'test', domain: 'cover', service: 'open_cover', entities: [v('cover.garage_door')], confirm: true, confirm_token: first.confirm_token });
    expect(wrong.status).toBe('blocked'); expect(t.ha.states.get('cover.garage_door')!.state).toBe('closed');
    const ok = await executeAction(t.home, { tool: 'test', domain: 'lock', service: 'unlock', entities: [v('lock.front_door')], confirm: true, confirm_token: first.confirm_token, settleMs: 600 });
    expect(ok.status).toBe('done'); expect(t.ha.states.get('lock.front_door')!.state).toBe('unlocked');
    const rec = findWrite(ok.write_id!)!; expect(rec.sensitive).toBe(true); expect(rec.confirmed).toBe(true);
  });

  it('refuses denied domains and logs the attempt', async () => {
    const n = t.mock.calls.length;
    const r = await executeAction(t.home, { tool: 'test', domain: 'shell_command', service: 'reboot', entities: [] });
    expect(r.status).toBe('blocked'); expect(t.mock.calls.length).toBe(n);
    expect(recentWrites(1)[0]).toMatchObject({ result: 'blocked', action: 'shell_command.reboot' });
  });

  it('reports a Home Assistant error without pretending it worked', async () => {
    const r = await executeAction(t.home, { tool: 'test', domain: 'climate', service: 'set_temperature', entities: [v('climate.hallway')], data: { temperature: 95 }, settleMs: 200 });
    expect(r.status).toBe('error'); expect(r.summary).toMatch(/out of range/);
    expect(findWrite(r.write_id!)!.result).toBe('error');
  });

  it('says so when a device accepts a command but never changes', async () => {
    t.mock.deaf.add('light.kitchen_cupboards');
    const r = await executeAction(t.home, { tool: 'test', domain: 'light', service: 'turn_on', entities: [v('light.kitchen_cupboards')] });
    t.mock.deaf.delete('light.kitchen_cupboards');
    expect(r.status).toBe('done'); expect(r.verified).toBe(false); expect(r.summary).toMatch(/NOT confirmed.*Kitchen Cupboards still reports off/);
    expect(findWrite(r.write_id!)!.note).toMatch(/no state change observed/);
  });

  it('redacts codes in the log', async () => {
    await executeAction(t.home, { tool: 'test', domain: 'alarm_control_panel', service: 'alarm_arm_away', entities: [v('alarm_control_panel.home')], data: { code: '4321' } });
    const last = lines().at(-1);
    expect(JSON.stringify(last)).not.toContain('4321'); expect(last.data.code).toBe('<redacted>');
  });

  it('logs every attempt as one JSON line with who and when', () => {
    for (const l of lines()) { expect(l.id).toMatch(/^w_/); expect(l.ts).toMatch(/^\d{4}-/); expect(l.client).toBeTruthy(); expect(['ok', 'error', 'preview', 'blocked', 'rate_limited']).toContain(l.result); }
  });
});

describe('snapshot and restore', () => {
  it('puts a coloured light back exactly', async () => {
    const id = 'light.reading_lamp_2';
    const prior = snapshotOf(t.ha.states.get(id));
    expect(prior).toMatchObject({ state: 'on', brightness: 200, color_mode: 'xy' });
    await executeAction(t.home, { tool: 'test', domain: 'light', service: 'turn_off', entities: [v(id)], settleMs: 500 });
    expect(t.ha.states.get(id)!.state).toBe('off');
    expect(matchesSnapshot(snapshotOf(t.ha.states.get(id)), prior)).toBe(false);
    const plan = restorePlan(id, prior);
    expect(plan).toEqual([{ domain: 'light', service: 'turn_on', data: { brightness: 200, xy_color: [0.45, 0.41] } }]);
    for (const s of plan) await executeAction(t.home, { tool: 'test', domain: s.domain, service: s.service, entities: [v(id)], data: s.data, settleMs: 500 });
    expect(matchesSnapshot(snapshotOf(t.ha.states.get(id)), prior)).toBe(true);
  });
  it('plans restores per domain', () => {
    expect(restorePlan('light.x', { state: 'off' })).toEqual([{ domain: 'light', service: 'turn_off', data: {} }]);
    expect(restorePlan('cover.x', { state: 'open', current_position: 40 })).toEqual([{ domain: 'cover', service: 'set_cover_position', data: { position: 40 } }]);
    expect(restorePlan('climate.x', { state: 'heat', temperature: 68 }).map((s) => s.service)).toEqual(['set_hvac_mode', 'set_temperature']);
    expect(restorePlan('media_player.x', { state: 'playing', volume_level: 0.3, is_volume_muted: false }).map((s) => s.service)).toEqual(['volume_set', 'volume_mute']);
    expect(restorePlan('light.x', { state: 'unavailable' })).toEqual([]);
  });
});

describe('history and logbook', () => {
  it('reads spans and ISO times', () => {
    const now = Date.parse('2026-12-06T12:00:00Z');
    expect(parseWhen('6h', 0, now).toISOString()).toBe('2026-12-06T06:00:00.000Z');
    expect(parseWhen('2d ago', 0, now).toISOString()).toBe('2026-12-04T12:00:00.000Z');
    expect(parseWhen(undefined, 3600_000, now).toISOString()).toBe('2026-12-06T11:00:00.000Z');
    expect(parseWhen('2026-12-01T00:00:00Z', 0, now).toISOString()).toBe('2026-12-01T00:00:00.000Z');
    expect(() => parseWhen('yesterday-ish', 0, now)).toThrow();
  });
  it('summarises numeric and discrete history', async () => {
    const base = Date.parse('2026-12-06T00:00:00Z');
    t.mock.history['sensor.kitchen_temperature'] = Array.from({ length: 200 }, (_, i) => ({ state: String(68 + (i % 5)), last_changed: new Date(base + i * 60000).toISOString() }));
    t.mock.history['light.bedside'] = [{ state: 'off', last_changed: new Date(base).toISOString() }, { state: 'on', last_changed: new Date(base + 30 * 60000).toISOString() }, { state: 'off', last_changed: new Date(base + 90 * 60000).toISOString() }];
    const s = await getHistory(t.ha, ['sensor.kitchen_temperature', 'light.bedside'], new Date(base), new Date(base + 200 * 60000));
    expect(s[0]).toMatchObject({ kind: 'numeric', samples: 200, min: 68, max: 72, unit: '°F' });
    expect(s[0]!.points!.length).toBeLessThanOrEqual(48);
    expect(s[1]).toMatchObject({ kind: 'discrete' });
    expect(s[1]!.transitions!.map((x) => x.state)).toEqual(['off', 'on', 'off']);
    expect(s[1]!.durations).toMatchObject({ on: 60, off: 140 });
  });
  it('returns the logbook newest first', async () => {
    t.mock.logbook = [{ when: '2026-12-06T01:00:00Z', name: 'Bedside Lamp', entity_id: 'light.bedside', state: 'on' }, { when: '2026-12-06T02:00:00Z', name: 'Bedside Lamp', entity_id: 'light.bedside', state: 'off', context_domain: 'automation', context_name: 'Night' }];
    const lb = await getLogbook(t.ha, new Date(0), new Date(), ['light.bedside'], 10);
    expect(lb.total).toBe(2); expect(lb.entries[0]).toMatchObject({ message: 'changed to off', by: 'automation Night' });
  });
});
