import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setup } from './helpers.js';
import { checkConfirmToken, classify, issueConfirmToken } from '../src/safety.js';
import { verdictFor } from '../src/actions.js';
import { LIMITS } from '../src/config.js';
import { scrub } from '../src/log.js';
import { hit, Limiter } from '../src/ratelimit.js';

let t: Awaited<ReturnType<typeof setup>>;
beforeAll(async () => { t = await setup(); });
afterAll(async () => { await t.teardown(); });
const v = (id: string) => t.home.view(id)!;
const level = (domain: string, service: string, ids: string[], data = {}) => verdictFor(t.home, { domain, service, entities: ids.map(v), data }).level;

describe('safety verdicts', () => {
  it('lets ordinary lights and switches through', () => {
    expect(level('light', 'turn_on', ['light.bedside'])).toBe('allow');
    expect(level('switch', 'turn_off', ['switch.coffee_maker'])).toBe('allow');
    expect(level('cover', 'close_cover', ['cover.bedroom_blinds'])).toBe('allow');
    expect(level('climate', 'set_temperature', ['climate.hallway'], { temperature: 70 })).toBe('allow');
  });
  it('gates locks in both directions', () => { expect(level('lock', 'unlock', ['lock.front_door'])).toBe('confirm'); expect(level('lock', 'lock', ['lock.front_door'])).toBe('confirm'); });
  it('gates garage doors', () => { expect(level('cover', 'open_cover', ['cover.garage_door'])).toBe('confirm'); });
  it('gates the alarm', () => { expect(level('alarm_control_panel', 'alarm_disarm', ['alarm_control_panel.home'])).toBe('confirm'); expect(level('alarm_control_panel', 'alarm_arm_away', ['alarm_control_panel.home'])).toBe('confirm'); });
  it('gates turning cameras and camera switches off, but not on', () => {
    expect(level('camera', 'turn_off', ['camera.porch'])).toBe('confirm');
    expect(level('switch', 'turn_off', ['switch.porch_camera_enabled'])).toBe('confirm');
    expect(level('switch', 'toggle', ['switch.porch_camera_enabled'])).toBe('confirm');
    expect(level('switch', 'turn_on', ['switch.porch_camera_enabled'])).toBe('allow');
  });
  it('treats helper switches on a camera device as security gear', () => { expect(level('switch', 'turn_off', ['switch.porch_detection'])).toBe('confirm'); });
  it('catches security entities hidden inside homeassistant.turn_off', () => { expect(level('homeassistant', 'turn_off', ['light.bedside', 'lock.front_door'])).toBe('confirm'); });
  it('gates disabling alert automations', () => { expect(level('automation', 'turn_off', ['automation.person_alert'])).toBe('confirm'); expect(level('automation', 'turn_off', ['automation.porch_light_at_dusk'])).toBe('allow'); });
  it('gates bulk writes', () => {
    const many = [...t.ha.states.keys()].filter((id) => id.startsWith('light.strip_segment_'));
    expect(many.length).toBeGreaterThan(LIMITS.bulkConfirm);
    expect(level('light', 'turn_on', many)).toBe('confirm');
  });
  it('gates restarts and refuses dangerous domains', () => {
    expect(level('homeassistant', 'restart', [])).toBe('confirm');
    expect(level('homeassistant', 'stop', [])).toBe('deny');
    expect(level('shell_command', 'reboot', [])).toBe('deny');
    expect(level('hassio', 'host_shutdown', [])).toBe('deny');
  });
  it('allows only add-on restart/start/stop from hassio, each with a yes, and only by slug', () => {
    for (const service of ['addon_restart', 'addon_start', 'addon_stop']) expect(classify({ domain: 'hassio', service, entities: [], data: { addon: 'a0d7b954_govee2mqtt' } }).level).toBe('confirm');
    for (const service of ['host_reboot', 'host_shutdown', 'addon_stdin', 'addon_update', 'backup_full', 'restore_full', 'app_restart']) expect(classify({ domain: 'hassio', service, entities: [], data: { addon: 'x' } }).level).toBe('deny');
    for (const service of ['app_restart', 'app_start', 'app_stop']) expect(classify({ domain: 'hassio', service, entities: [], data: { app: 'b9845f46_govee2mqtt' } }).level).toBe('confirm');
    expect(classify({ domain: 'hassio', service: 'app_stdin', entities: [], data: { app: 'core_ssh', input: {} } }).level).toBe('deny');
    expect(classify({ domain: 'hassio', service: 'app_restart', entities: [], data: { addon: 'core_ssh' } }).level).toBe('deny');
    expect(classify({ domain: 'hassio', service: 'addon_restart', entities: [], data: {} }).level).toBe('deny');
    expect(classify({ domain: 'hassio', service: 'addon_restart', entities: [], data: { addon: 'core_ssh', input: 'x' } }).level).toBe('deny');
    expect(classify({ domain: 'hassio', service: 'addon_restart', entities: [], data: { addon: '../x' } }).level).toBe('deny');
  });
  it('explains itself', () => { const r = classify({ domain: 'lock', service: 'unlock', entities: [v('lock.front_door')], data: {} }); expect(r.level === 'confirm' && r.reasons.join(' ')).toMatch(/security/); });
});

describe('confirmation tokens', () => {
  const action = { domain: 'lock', service: 'unlock', entities: ['lock.front_door'], data: {} };
  it('accepts the token for the exact action', () => { const { token } = issueConfirmToken(action); expect(checkConfirmToken(token, action).ok).toBe(true); });
  it('is independent of key order', () => { const { token } = issueConfirmToken({ a: 1, b: { c: 2, d: 3 } }); expect(checkConfirmToken(token, { b: { d: 3, c: 2 }, a: 1 }).ok).toBe(true); });
  it('rejects a token issued for a different target', () => { const { token } = issueConfirmToken(action); expect(checkConfirmToken(token, { ...action, entities: ['lock.back_door'] }).ok).toBe(false); });
  it('rejects a token when the data changed', () => { const { token } = issueConfirmToken(action); expect(checkConfirmToken(token, { ...action, data: { code: '1' } }).ok).toBe(false); });
  it('rejects after expiry', () => { const { token } = issueConfirmToken(action, Date.now() - LIMITS.confirmTtlMs - 1000); const r = checkConfirmToken(token, action); expect(r.ok).toBe(false); if (!r.ok) expect(r.error).toMatch(/expired/); });
  it('rejects a missing, forged or stretched token', () => {
    expect(checkConfirmToken(undefined, action).ok).toBe(false);
    expect(checkConfirmToken('true', action).ok).toBe(false);
    const { token } = issueConfirmToken(action);
    const far = (Date.now() + 86400000).toString(36) + '.' + token.split('.')[1];
    expect(checkConfirmToken(far, action).ok).toBe(false);
  });
});

describe('rate limits and log hygiene', () => {
  it('limits per sliding window', () => { const h: number[] = []; const rules: [number, number][] = [[3, 1000]]; expect([1, 2, 3, 4].map((i) => hit(h, rules, i))).toEqual([false, false, false, true]); expect(hit(h, rules, 1500)).toBe(false); });
  it('keeps keys separate', () => { const l = new Limiter([[1, 1000]]); expect(l.limited('a', 1)).toBe(false); expect(l.limited('a', 2)).toBe(true); expect(l.limited('b', 2)).toBe(false); });
  it('scrubs tokens and the connector secret from log lines', () => {
    expect(scrub('Bearer eyJhbGciOiJIUzI1NiJ9.eyJpc3MiOiJhYmNkZWYifQ.c2lnbmF0dXJlMTIz')).not.toMatch(/eyJ/);
    expect(scrub('POST /ha/abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ/mcp')).toBe('POST /ha/<secret>/mcp');
  });
});
