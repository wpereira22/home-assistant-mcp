// Intents and plans against the mock: a preview changes nothing; a run performs only the allowed steps, in order,
// through the one write path, with the plan id in the audit log; anything sensitive (lock, garage, alarm, siren,
// camera) is never executed by the runner and comes back as needs_confirmation; expired, altered and reused plan ids
// are refused.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setup } from './helpers.js';
import { AFTERNOON, MIN, intelHouse, until } from './intel-fixtures.js';
import { executeAction } from '../src/actions.js';
import { findAnomalies } from '../src/intel/anomalies.js';
import { setIntelConfigFile } from '../src/intel/config.js';
import { INTENTS, buildPlan, detectIntent, getPlan, planText, runPlan, runText, type Plan, type PlanArgs } from '../src/intel/plans.js';
import { clock, takeSnap } from '../src/intel/util.js';

const EVENING = Date.parse('2026-12-11T02:00:00Z'); // 9:00 PM Thursday in New York
let t: Awaited<ReturnType<typeof setup>>; let initial: Map<string, { state: string; attributes: Record<string, any> }>; let cfgFile = '';
beforeAll(async () => {
  t = await setup(intelHouse);
  cfgFile = join(t.dir, 'intel.json'); setIntelConfigFile(cfgFile);
  initial = new Map([...t.mock.states].map(([k, v]) => [k, { state: v.state, attributes: { ...v.attributes } }]));
});
/** Every test starts from the same house, an empty call list and an empty audit log. */
beforeEach(async () => {
  clock.now = () => AFTERNOON; rmSync(cfgFile, { force: true }); t.mock.deaf.clear();
  for (const [id, s] of initial) {
    const cur = t.mock.states.get(id)!;
    if (cur.state !== s.state || JSON.stringify(cur.attributes) !== JSON.stringify(s.attributes)) { cur.attributes = {}; t.mock.setState(id, s.state, s.attributes); }
  }
  await until(() => [...initial].every(([id, s]) => t.ha.states.get(id)?.state === s.state));
  t.mock.calls.length = 0; writeFileSync(t.auditFile, '');
});
afterAll(async () => { clock.now = () => Date.now(); await t.teardown(); });

const tell = async (id: string, state: string, attrs?: Record<string, any>) => { t.mock.setState(id, state, attrs); await until(() => t.ha.states.get(id)?.state === state); };
const st = (id: string) => t.ha.states.get(id)!.state;
const lines = () => readFileSync(t.auditFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const calls = () => t.mock.calls.map((c) => `${c.domain}.${c.service} ${[].concat(c.target?.entity_id ?? []).join(',')}`);
const houseJson = () => JSON.stringify([...t.ha.states].map(([k, v]) => [k, v.state, v.attributes]));
function plan(args: PlanArgs, deps = {}): Plan {
  const r = buildPlan(takeSnap(t.home), deps, args);
  if (!r.ok) throw new Error(`no plan: ${r.error}`);
  if (!r.stored) throw new Error('nothing to do');
  return r.plan;
}
const run = async (a: Parameters<typeof runPlan>[1]) => { const r = await runPlan(t.home, a); if (!r.ok) throw new Error(r.error); return r.result; };
const brief = (p: Plan) => p.steps.map((s) => `${s.id} ${s.domain}.${s.service} ${s.entity_ids.join(',')} ${s.optional ? 'optional' : s.gate}`);

describe('intents', () => {
  it('recognises what people say', () => {
    const said: Record<string, string> = {
      "I'm heading to bed": 'bedtime', goodnight: 'bedtime', 'movie time': 'movie', "I'm leaving": 'leaving', 'heading out for a bit': 'leaving', "I'm home": 'arriving', 'good morning': 'morning',
      focus: 'focus', 'time to relax': 'relax', 'everything off except the bedroom': 'all_off', 'turn off all the lights': 'all_off',
    };
    for (const [text, intent] of Object.entries(said)) expect([text, detectIntent(text)]).toEqual([text, intent]);
    expect(detectIntent('what is the weather')).toBeNull();
    expect(Object.keys(INTENTS).sort()).toEqual(['all_off', 'arriving', 'bedtime', 'focus', 'leaving', 'morning', 'movie', 'relax']);
  });
  it('asks for explicit steps when it has no routine for the words', () => {
    const r = buildPlan(takeSnap(t.home), {}, { intent: 'make it feel like a spaceship' });
    expect(r.ok).toBe(false); if (r.ok) return;
    expect(r.error).toMatch(/do not have a routine for "make it feel like a spaceship"\. Known intents: bedtime .*pass "steps"/); expect(r.data).toEqual({ intents: Object.keys(INTENTS) });
    expect(lines()).toEqual([]);
  });
});

describe('a preview changes nothing', () => {
  it('builds a bedtime plan from what the house already has, calls no service and touches no state', () => {
    const before = houseJson();
    const p = plan({ intent: "I'm heading to bed" });
    expect(brief(p)).toEqual(['s1 script.turn_on script.good_night allow', 's2 input_boolean.turn_on input_boolean.sleep_mode allow', 's3 media_player.media_pause media_player.living_room_speaker optional']);
    expect(p.steps[0]).toMatchObject({ label: 'Run script Lights off', source: 'house', why: "the house's own goodnight routine (script.good_night)" });
    expect(p.notes.join(' ')).toMatch(/Lights off decides which lights go off/); expect(p.notes.join(' ')).toMatch(/Speaker volume and grouping, the thermostat and cameras are left exactly as they are/);
    expect(t.mock.calls).toEqual([]); expect(houseJson()).toBe(before);
    // the preview itself is in the audit log, as a preview, with the plan id
    expect(lines()).toHaveLength(1);
    expect(lines()[0]).toMatchObject({ tool: 'ha_plan', result: 'preview', action: 'plan.create', data: { plan_id: p.id, intent: 'bedtime', steps: 3 } }); expect(lines()[0].note).toBe(`plan ${p.id}: I'm heading to bed`);
    const text = planText(p, true);
    expect(text).toMatch(/^PREVIEW, nothing has changed\. Plan for "I'm heading to bed" \(bedtime\), valid until /);
    expect(text).toMatch(/Will run, in order:\ns1\. Run script Lights off \(script\.good_night\)/); expect(text).toMatch(/Optional, only if asked \(pass the step ids in include_optional\):\ns3\. Pause Living Room/);
    expect(text).toContain(`ha_plan_run plan_id="${p.id}"`);
    expect(Date.parse(p.expires_at) - Date.parse(p.created_at)).toBe(10 * MIN);
  });
  it('previews sensitive steps without minting any confirmation token', async () => {
    await tell('lock.front_door', 'unlocked'); await tell('cover.garage_door', 'open');
    const before = houseJson();
    const p = plan({ intent: "I'm leaving" });
    expect(brief(p)).toEqual([
      's1 light.turn_off light.kitchen_island allow', 's2 light.turn_off light.reading_lamp_2 allow', 's3 media_player.media_pause media_player.living_room_speaker allow',
      's4 lock.lock lock.front_door confirm', 's5 cover.close_cover cover.garage_door confirm', 's6 alarm_control_panel.alarm_arm_away alarm_control_panel.home optional',
    ]);
    expect(p.steps[3]!.reasons).toEqual(['lock is a security domain']); expect(p.steps[5]!.gate).toBe('confirm');
    expect(JSON.stringify(p)).not.toMatch(/confirm_token/);
    expect(planText(p, true)).toMatch(/Needs the person's yes, one by one \(a plan never runs these\):\ns4\. Lock Front Door \(lock\.front_door\): unlocked right now \[lock is a security domain\]/);
    expect(p.notes.join(' ')).toMatch(/The thermostat stays as it is/);
    expect(t.mock.calls).toEqual([]); expect(houseJson()).toBe(before); expect(lines().map((l) => l.result)).toEqual(['preview']);
  });
  it('stores nothing when there is nothing to do', async () => {
    await tell('light.kitchen_island', 'off'); await tell('light.reading_lamp_2', 'off');
    const r = buildPlan(takeSnap(t.home), {}, { intent: 'all the lights off' });
    expect(r).toMatchObject({ ok: true, stored: false }); if (!r.ok) return;
    expect(planText(r.plan, false)).toMatch(/^Nothing to do for "all the lights off"/);
    expect(lines()).toEqual([]);
    expect(await runPlan(t.home, { plan_id: r.plan.id })).toMatchObject({ ok: false, error: expect.stringMatching(/plan not found/) });
  });
});

describe('running a plan', () => {
  it('runs the allowed steps in order through the write path and logs each with the plan id', async () => {
    const p = plan({ intent: "I'm heading to bed" });
    const res = await run({ plan_id: p.id });
    expect(calls()).toEqual(['script.turn_on script.good_night', 'input_boolean.turn_on input_boolean.sleep_mode']); // the optional pause did not run
    expect(st('input_boolean.sleep_mode')).toBe('on'); expect(st('media_player.living_room_speaker')).toBe('playing');
    expect(res).toMatchObject({ plan_id: p.id, intent: 'bedtime', status: 'done', needs_confirmation: [] });
    expect(res.steps.map((s) => `${s.step} ${s.status}`)).toEqual(['s1 done', 's2 done']);
    expect(res.steps[0]!.summary).toMatch(/^Started script Lights off \(write w_/);
    expect(res.write_ids).toHaveLength(2); expect(res.undo).toEqual([`ha_undo write_id="${res.write_ids[1]}"`, `ha_undo write_id="${res.write_ids[0]}"`]);
    expect(res.still_on).toEqual({ lights: 2, rooms: ['Kitchen', 'Living Room'] }); // the mock's script switches nothing off, and the run says so
    // audit: the preview, one line per write, and the closing line; every write can be traced to the plan
    const log = lines();
    expect(log.every((l) => l.tool === 'ha_plan' || l.tool === 'ha_plan_run')).toBe(true);
    const writes = log.filter((l) => res.write_ids.includes(l.id));
    expect(writes.map((l) => `${l.action} ${l.result}`)).toEqual(['script.turn_on ok', 'input_boolean.turn_on ok']);
    for (const id of res.write_ids) expect(log.some((l) => String(l.note).includes(`plan ${p.id} step`) && (l.id === id || l.data?.write_id === id))).toBe(true);
    expect(writes[1].note).toBe(`plan ${p.id} step 2/2 (s2): tells the house's automations it is bedtime`);
    expect(log.at(-1)).toMatchObject({ tool: 'ha_plan_run', action: 'plan.run', result: 'ok', note: `plan ${p.id} finished: done`, data: { plan_id: p.id, status: 'done', writes: res.write_ids } });
    const text = runText(res);
    expect(text).toMatch(/\(bedtime\): 2 of 2 steps ran\./); expect(text).toMatch(/Still on: 2 lights \(Kitchen and Living Room\)\./); expect(text).toMatch(/Undo the whole plan, newest first: ha_undo write_id="w_/);
  });
  it('runs a plan once: the same id is refused the second time', async () => {
    const p = plan({ intent: 'goodnight' });
    await run({ plan_id: p.id });
    const n = t.mock.calls.length;
    const again = await runPlan(t.home, { plan_id: p.id });
    expect(again).toMatchObject({ ok: false, error: expect.stringMatching(/this plan already ran at .*a plan runs once/) });
    expect(t.mock.calls.length).toBe(n);
  });
  it('two runs of the same plan at the same moment: one runs, the other is refused', async () => {
    const p = plan({ intent: 'all lights off' });
    const both = await Promise.all([runPlan(t.home, { plan_id: p.id }), runPlan(t.home, { plan_id: p.id })]);
    expect(both.map((r) => r.ok).sort()).toEqual([false, true]);
    expect(calls()).toEqual(['light.turn_off light.kitchen_island', 'light.turn_off light.reading_lamp_2']);
  });
  it('runs an optional step only when it is listed', async () => {
    const p = plan({ intent: "I'm heading to bed" });
    const res = await run({ plan_id: p.id, include_optional: ['s3'] });
    expect(calls()).toEqual(['script.turn_on script.good_night', 'input_boolean.turn_on input_boolean.sleep_mode', 'media_player.media_pause media_player.living_room_speaker']);
    expect(st('media_player.living_room_speaker')).toBe('paused'); expect(res.write_ids).toHaveLength(3);
  });
  it('can run just some steps, and rejects step ids the plan does not have without using it up', async () => {
    const p = plan({ intent: "I'm heading to bed" });
    const bad = await runPlan(t.home, { plan_id: p.id, only: ['s9'] });
    expect(bad).toMatchObject({ ok: false, error: expect.stringMatching(/no such step in this plan: s9\. Steps: s1 \(Run script Lights off\)/) });
    expect(t.mock.calls).toEqual([]);
    const res = await run({ plan_id: p.id, only: ['s2'] });
    expect(calls()).toEqual(['input_boolean.turn_on input_boolean.sleep_mode']); expect(res.steps.map((s) => s.step)).toEqual(['s2']);
  });
  it('dry_run re-checks and changes nothing, and the plan stays valid', async () => {
    const p = plan({ intent: 'everything off' });
    const before = houseJson();
    const dry = await run({ plan_id: p.id, dry_run: true });
    expect(dry.status).toBe('dry_run'); expect(dry.steps.map((s) => s.status)).toEqual(['would_run', 'would_run', 'would_run']); expect(dry.write_ids).toEqual([]);
    expect(t.mock.calls).toEqual([]); expect(houseJson()).toBe(before); expect(runText(dry)).toMatch(/nothing changed and the plan is still valid/);
    expect((await run({ plan_id: p.id })).status).toBe('done');
  });
  it('re-checks every step against the house as it is at run time', async () => {
    const p = plan({ intent: 'all lights off' });
    expect(brief(p)).toEqual(['s1 light.turn_off light.kitchen_island allow', 's2 light.turn_off light.reading_lamp_2 allow']);
    await tell('light.kitchen_island', 'off'); // someone switched it off between the preview and the go
    const res = await run({ plan_id: p.id });
    expect(calls()).toEqual(['light.turn_off light.reading_lamp_2']);
    expect(res.steps.map((s) => `${s.step} ${s.status}`)).toEqual(['s1 skipped', 's2 done']); expect(res.steps[0]!.summary).toMatch(/already off \(changed since the preview\)/);
    expect(res).toMatchObject({ status: 'done', still_on: { lights: 0, rooms: [] } }); expect(runText(res)).toMatch(/All lights are off now\./);
    expect(lines().at(-1).data).toMatchObject({ skipped: ['s1'], writes: res.write_ids });
  });
  it('"everything off except the bedroom" leaves the bedroom alone and says so', async () => {
    await tell('light.bedside', 'on');
    const p = plan({ intent: 'everything off except the bedroom' });
    expect(brief(p)).toEqual(['s1 light.turn_off light.kitchen_island allow', 's2 light.turn_off light.reading_lamp_2 allow', 's3 media_player.media_pause media_player.living_room_speaker allow']);
    expect(p.skipped).toEqual([{ what: 'Turn off Bedside Lamp', why: 'you asked to leave this alone', entity_ids: ['light.bedside'] }]); expect(p.notes[0]).toBe('Left alone as asked: Bedroom.');
    const res = await run({ plan_id: p.id });
    expect(calls()).toEqual(['light.turn_off light.kitchen_island', 'light.turn_off light.reading_lamp_2', 'media_player.media_pause media_player.living_room_speaker']);
    expect(st('light.bedside')).toBe('on'); expect(res.still_on).toEqual({ lights: 1, rooms: ['Bedroom'] });
    // keep_on does the same for a named entity, and an unknown name is an error rather than a guess
    await tell('light.kitchen_island', 'on');
    expect(brief(plan({ intent: 'all lights off', keep_on: 'kitchen island' }))).toEqual(['s1 light.turn_off light.bedside allow']);
    expect(buildPlan(takeSnap(t.home), {}, { intent: 'all lights off', keep_on: 'the flux capacitor' })).toMatchObject({ ok: false, error: expect.stringMatching(/could not tell what to leave alone: "the flux capacitor"/) });
  });
  it('reports a device that accepted the command and did not move, keeps the plan id findable, and the anomaly check picks it up', async () => {
    clock.now = () => Date.now();
    t.mock.deaf.add('light.bedside');
    const p = plan({ steps: [{ entity: 'light.bedside', action: 'turn_on', why: 'reading light' }] });
    const res = await run({ plan_id: p.id });
    expect(res.status).toBe('partial'); expect(res.steps[0]).toMatchObject({ status: 'unconfirmed' }); expect(res.steps[0]!.summary).toMatch(/NOT confirmed/); expect(st('light.bedside')).toBe('off');
    const log = lines(); const w = log.find((l) => l.id === res.write_ids[0])!;
    expect(w.note).toBe('no state change observed for light.bedside');
    expect(log.find((l) => l.action === 'plan.step')).toMatchObject({ data: { plan_id: p.id, step: 's1', write_id: w.id }, note: expect.stringContaining(`plan ${p.id} step 1/1 (s1)`) });
    expect(runText(res)).toMatch(/s1\. UNCONFIRMED: Sent, but NOT confirmed/);
    const flags = findAnomalies(takeSnap(t.home), { kinds: ['unresponsive'] }).flags;
    expect(flags[0]).toMatchObject({ id: 'unresponsive:light.bedside', title: 'Bedside Lamp accepts commands but never responds' });
  }, 15000);
  it('leaves outdoor lights on unless they are named', async () => {
    await tell('light.bedside', 'on', { friendly_name: 'Porch Light' });
    const p = plan({ intent: 'all lights off' });
    expect(brief(p)).toEqual(['s1 light.turn_off light.kitchen_island allow', 's2 light.turn_off light.reading_lamp_2 allow']);
    expect(p.skipped).toEqual([{ what: 'Turn off Porch Light', why: 'outdoor light, usually on a schedule: left as it is (name it to include it)', entity_ids: ['light.bedside'] }]);
    expect(brief(plan({ intent: 'all lights off, outside too' }))).toEqual(['s1 light.turn_off light.bedside allow', 's2 light.turn_off light.kitchen_island allow', 's3 light.turn_off light.reading_lamp_2 allow']);
  });
  it('caps the number of steps and the lifetime from intel.json', () => {
    writeFileSync(cfgFile, JSON.stringify({ plan_max_steps: 1, plan_ttl_minutes: 3 }));
    const p = plan({ intent: 'all lights off' });
    expect(p.steps).toHaveLength(1); expect(p.skipped.at(-1)).toMatchObject({ what: 'Turn off Reading Lamp 2', why: 'the plan is capped at 1 steps; ask for this separately' });
    expect(Date.parse(p.expires_at) - AFTERNOON).toBe(3 * MIN);
  });
});

describe('sensitive steps are never run by the plan runner', () => {
  it('"I\'m leaving": lights and media run; the lock and the garage come back as needs_confirmation, untouched', async () => {
    await tell('lock.front_door', 'unlocked'); await tell('cover.garage_door', 'open');
    const p = plan({ intent: "I'm leaving" });
    const res = await run({ plan_id: p.id });
    expect(calls()).toEqual(['light.turn_off light.kitchen_island', 'light.turn_off light.reading_lamp_2', 'media_player.media_pause media_player.living_room_speaker']);
    expect(st('lock.front_door')).toBe('unlocked'); expect(st('cover.garage_door')).toBe('open'); expect(st('alarm_control_panel.home')).toBe('disarmed');
    expect(res.status).toBe('partial'); expect(res.steps.map((s) => `${s.step} ${s.status}`)).toEqual(['s1 done', 's2 done', 's3 done', 's4 needs_confirmation', 's5 needs_confirmation']);
    expect(res.write_ids).toHaveLength(3);
    const [lock, garage] = res.needs_confirmation;
    expect(lock).toMatchObject({ step: 's4', action: 'lock.lock', entities: ['lock.front_door'], reasons: ['lock is a security domain'] });
    expect(lock!.confirm_with).toEqual({ tool: 'ha_security', args: { entity: 'lock.front_door', action: 'lock', confirm: true, confirm_token: lock!.confirm_token } });
    expect(garage!.confirm_with).toEqual({ tool: 'ha_cover', args: { entity: 'cover.garage_door', action: 'close', confirm: true, confirm_token: garage!.confirm_token } });
    expect(lock!.confirm_token).toMatch(/^[0-9a-z]+\.[A-Za-z0-9_-]{22}$/); expect(lock!.confirm_token).not.toBe(garage!.confirm_token);
    // the audit log shows the two sensitive steps as previews, not writes, each carrying the plan id
    const previews = lines().filter((l) => l.result === 'preview' && l.tool === 'ha_plan_run');
    expect(previews.map((l) => `${l.action} ${l.sensitive}`)).toEqual(['lock.lock true', 'cover.close_cover true']);
    for (const l of previews) expect(l.note).toContain(`plan ${p.id} step`);
    expect(lines().at(-1).data).toMatchObject({ status: 'partial', needs_confirmation: ['s4', 's5'] });
    expect(runText(res)).toMatch(/s4\. NEEDS A YES, not run: Lock Front Door \(lock is a security domain\)\. After the person clearly agrees: ha_security \{"entity":"lock\.front_door","action":"lock","confirm":true,"confirm_token":"/);
    // the token is the write path's own, bound to that exact action: the person's yes, given through it, is what locks the door
    const wrong = await executeAction(t.home, { tool: 'ha_cover', domain: 'cover', service: 'close_cover', entities: [t.home.view('cover.garage_door')!], confirm: true, confirm_token: lock!.confirm_token });
    expect(wrong.status).toBe('blocked'); expect(st('cover.garage_door')).toBe('open');
    const yes = await executeAction(t.home, { tool: 'ha_security', domain: 'lock', service: 'lock', entities: [t.home.view('lock.front_door')!], confirm: true, confirm_token: lock!.confirm_token, settleMs: 600 });
    expect(yes.status).toBe('done'); expect(st('lock.front_door')).toBe('locked');
  });
  it('explicit steps: unlock, arm the alarm, a siren, a camera switch off and a bulk change are all handed back, and only the lamp runs', async () => {
    const strips = Array.from({ length: 30 }, (_, i) => `light.strip_segment_${String(i + 1).padStart(3, '0')}`);
    const p = plan({ steps: [
      { entity: 'lock.front_door', action: 'unlock' }, { entity: 'alarm_control_panel.home', action: 'arm_away' }, { entity: 'siren.porch_siren', action: 'turn_on' },
      { entity: 'switch.porch_camera_enabled', action: 'turn_off', why: 'stop recording' }, { entity: strips, action: 'turn_on' }, { entity: 'cover.garage_door', action: 'open' },
      { entity: 'light.bedside', action: 'turn_on', data: { brightness_pct: 30 }, why: 'reading light' },
    ] });
    expect(p.steps.map((s) => `${s.domain}.${s.service} ${s.gate}`)).toEqual(['light.turn_on allow', 'lock.unlock confirm', 'alarm_control_panel.alarm_arm_away confirm', 'siren.turn_on confirm', 'switch.turn_off confirm', 'light.turn_on confirm', 'cover.open_cover confirm']);
    expect(p.steps[5]!.reasons).toEqual(['this touches 30 entities at once (more than 25)']);
    const before = ['lock.front_door', 'alarm_control_panel.home', 'siren.porch_siren', 'switch.porch_camera_enabled', 'cover.garage_door', strips[0]!].map(st);
    const res = await run({ plan_id: p.id });
    expect(calls()).toEqual(['light.turn_on light.bedside']);
    expect(['lock.front_door', 'alarm_control_panel.home', 'siren.porch_siren', 'switch.porch_camera_enabled', 'cover.garage_door', strips[0]!].map(st)).toEqual(before);
    expect(before).toEqual(['locked', 'disarmed', 'off', 'on', 'closed', 'off']);
    expect(res.status).toBe('partial'); expect(res.write_ids).toHaveLength(1);
    expect(res.needs_confirmation.map((s) => `${s.action} → ${s.confirm_with!.tool} ${s.confirm_with!.args.action ?? s.confirm_with!.args.service}`)).toEqual([
      'lock.unlock → ha_security unlock', 'alarm_control_panel.alarm_arm_away → ha_security arm_away', 'siren.turn_on → ha_security siren_on',
      'switch.turn_off → ha_call_service turn_off', 'light.turn_on → ha_call_service turn_on', 'cover.open_cover → ha_cover open',
    ]);
    for (const s of res.needs_confirmation) { expect(s.confirm_token).toBeTruthy(); expect(s.confirm_with!.args).toMatchObject({ confirm: true, confirm_token: s.confirm_token }); expect(s.summary).toMatch(/^NOT run:/); }
    expect(lines().filter((l) => l.result === 'ok' && l.action !== 'plan.run').map((l) => l.action)).toEqual(['light.turn_on']);
  });
  it('a plan of only sensitive steps runs nothing at all, even when they are listed as optional extras to include', async () => {
    const p = plan({ steps: [{ entity: 'alarm_control_panel.home', action: 'arm_home', optional: true }, { entity: 'lock.front_door', action: 'unlock' }] });
    const res = await run({ plan_id: p.id, include_optional: p.steps.filter((s) => s.optional).map((s) => s.id) });
    expect(t.mock.calls).toEqual([]); expect(res.status).toBe('needs_confirmation'); expect(res.write_ids).toEqual([]); expect(res.undo).toEqual([]);
    expect(res.needs_confirmation.map((s) => s.action).sort()).toEqual(['alarm_control_panel.alarm_arm_home', 'lock.unlock']);
    expect(st('lock.front_door')).toBe('locked'); expect(st('alarm_control_panel.home')).toBe('disarmed');
  });
  it('arriving with the alarm armed hands the disarm back and never plans an unlock', async () => {
    clock.now = () => EVENING; await tell('alarm_control_panel.home', 'armed_away'); await tell('lock.front_door', 'locked');
    const p = plan({ intent: "I'm home" });
    expect(brief(p)).toEqual(['s1 scene.turn_on scene.relax_living_room allow', 's2 alarm_control_panel.alarm_disarm alarm_control_panel.home confirm']);
    expect(p.steps[0]!.why).toMatch(/Living Room scene that suits the evening \(the house already has it\)/); expect(p.notes.join(' ')).toMatch(/Unlocking a door is never part of a plan/);
    const res = await run({ plan_id: p.id });
    expect(calls()).toEqual(['scene.turn_on scene.relax_living_room']); expect(st('alarm_control_panel.home')).toBe('armed_away');
    expect(res.needs_confirmation[0]!.confirm_with).toMatchObject({ tool: 'ha_security', args: { entity: 'alarm_control_panel.home', action: 'disarm' } });
  });
  it('does not run a step that was previewed as needing a yes, even if by run time it no longer would', async () => {
    const strips = Array.from({ length: 30 }, (_, i) => `light.strip_segment_${String(i + 1).padStart(3, '0')}`);
    const p = plan({ steps: [{ entity: strips, action: 'turn_on' }] });
    expect(brief(p)).toEqual([`s1 light.turn_on ${strips.join(',')} confirm`]);
    for (const id of strips.slice(0, 20)) t.mock.setState(id, 'on'); // twenty of them get switched on by hand: ten left, under the bulk limit
    await until(() => strips.slice(0, 20).every((id) => st(id) === 'on'));
    const res = await run({ plan_id: p.id });
    expect(t.mock.calls).toEqual([]); expect(res.status).toBe('failed'); expect(res.steps[0]).toMatchObject({ status: 'not_run', entities: strips.slice(20) });
    expect(res.steps[0]!.summary).toMatch(/was shown as needing a yes\. Call ha_call_service for it directly\./);
    expect(strips.slice(20).map(st)).toEqual(Array(10).fill('off'));
  });
  it('refuses denied services and targets smuggled into data at preview time', () => {
    const r = buildPlan(takeSnap(t.home), {}, { steps: [{ entity: 'light.bedside', action: 'turn_on', data: { entity_id: 'lock.front_door' } }, { entity: 'light.bedside', action: 'lock.unlock' }, { entity: 'light.bedside', action: 'explode' }] });
    expect(r).toMatchObject({ ok: true, stored: false }); if (!r.ok) return;
    expect(r.plan.skipped.map((k) => k.why)).toEqual(['put targets in "entity", not in data, so the safety checks see them', 'lock.unlock cannot target a light entity', expect.stringMatching(/do not know the action "explode"/)]);
  });
});

describe('expired, altered and unknown plan ids', () => {
  it('refuses an expired plan and does nothing', async () => {
    const p = plan({ intent: 'all lights off' });
    clock.now = () => AFTERNOON + 9 * MIN; expect(getPlan(p.id).ok).toBe(true);
    clock.now = () => AFTERNOON + 11 * MIN;
    expect(await runPlan(t.home, { plan_id: p.id })).toMatchObject({ ok: false, error: expect.stringMatching(/this plan has expired: the house may have changed since the preview, so call ha_plan again/) });
    expect(await runPlan(t.home, { plan_id: p.id, dry_run: true })).toMatchObject({ ok: false });
    expect(t.mock.calls).toEqual([]); expect(st('light.kitchen_island')).toBe('on');
  });
  it('refuses an id that was altered in any part, including a pushed-out expiry', async () => {
    const p = plan({ intent: 'all lights off' });
    const [body, sig] = p.id.split('.') as [string, string]; const [, exp, rand] = body.split('_') as [string, string, string];
    const later = (parseInt(exp, 36) + 3_600_000).toString(36);
    const flip = (s: string) => (s[0] === 'a' ? 'b' : 'a') + s.slice(1);
    for (const id of [`${body}.${flip(sig)}`, `p_${later}_${rand}.${sig}`, `p_${exp}_${flip(rand)}.${sig}`, `${body}.${sig}x`, p.id.toUpperCase()]) {
      const r = await runPlan(t.home, { plan_id: id });
      expect([id, r.ok]).toEqual([id, false]); if (!r.ok) expect(r.error).toMatch(/plan id not recognised|not a plan id/);
    }
    clock.now = () => AFTERNOON + 30 * MIN; // the forged later expiry does not help either
    expect((await runPlan(t.home, { plan_id: `p_${later}_${rand}.${sig}` })).ok).toBe(false);
    expect(t.mock.calls).toEqual([]);
  });
  it('refuses things that are not plan ids, with what to do next', async () => {
    for (const id of ['', 'p_123', 'w_abc123', '../../etc/passwd', 'p_zzzzzzzz_0123456789ab.AAAAAAAAAAAAAAAA']) {
      const r = await runPlan(t.home, { plan_id: id });
      expect(r.ok).toBe(false); if (!r.ok) expect(r.error).toMatch(/call ha_plan/);
    }
    expect(t.mock.calls).toEqual([]);
  });
});

describe('prefers what the house already has; leaves audio alone', () => {
  it('movie time: the room scene, presence lighting off only if asked, TV and speakers untouched', () => {
    const p = plan({ intent: 'movie time' });
    expect(p.room).toBe('Living Room');
    expect(brief(p)).toEqual(['s1 scene.turn_on scene.relax_living_room allow', 's2 input_boolean.turn_off input_boolean.auto_lights optional']);
    expect(p.steps[0]).toMatchObject({ source: 'house', why: 'a scene the house already has for this (scene.relax_living_room)' });
    expect(p.notes).toEqual(['The TV, the speakers, their volume and their grouping stay exactly as they are.']);
  });
  it('focus picks the concentrate scene; in a room without scenes it sets the lights; good morning runs the house script', async () => {
    expect(brief(plan({ intent: 'focus' }))).toEqual(['s1 scene.turn_on scene.concentrate_living_room allow']);
    const k = plan({ intent: 'focus', room: 'Kitchen' });
    expect(k.steps[0]).toMatchObject({ domain: 'light', service: 'turn_on', data: { brightness_pct: 100 }, entity_ids: ['light.kitchen', 'light.kitchen_island', 'light.kitchen_cupboards'] });
    expect(k.steps[1]).toMatchObject({ service: 'media_pause', optional: true, why: 'playing in another room; pause it if it distracts' });
    await tell('input_boolean.sleep_mode', 'on');
    expect(brief(plan({ intent: 'good morning' }))).toEqual(['s1 script.turn_on script.morning_routine allow', 's2 input_boolean.turn_off input_boolean.sleep_mode allow']);
    expect(buildPlan(takeSnap(t.home), {}, { intent: 'focus', room: 'Observatory' })).toMatchObject({ ok: false, error: expect.stringMatching(/No room matches "Observatory"\. Rooms: /) });
  });
  it('bedtime without a house routine switches off everything outside the bedroom and says what it left', async () => {
    await tell('script.good_night', 'unavailable'); await tell('light.bedside', 'on');
    const p = plan({ intent: 'bedtime' });
    expect(brief(p)).toEqual(['s1 light.turn_off light.kitchen_island allow', 's2 light.turn_off light.reading_lamp_2 allow', 's3 media_player.media_pause media_player.living_room_speaker allow', 's4 input_boolean.turn_on input_boolean.sleep_mode allow']);
    expect(p.notes.join(' ')).toMatch(/Left on for you: Bedroom \(1 light\)\. Say "everything off" when you want those off too\./);
  });
  it('arriving in daylight plans no lights', () => {
    const r = buildPlan(takeSnap(t.home), {}, { intent: "I'm home" });
    expect(r).toMatchObject({ ok: true, stored: false }); if (r.ok) expect(r.plan.notes[0]).toBe('It is light outside, so no lights are planned.');
  });
  it('no built-in routine ever touches volume or grouping, and an explicit volume step needs to have been asked for', () => {
    for (const intent of ["I'm heading to bed", "I'm leaving", 'movie time', 'focus', 'relax', 'everything off', 'good morning']) {
      const r = buildPlan(takeSnap(t.home), {}, { intent });
      expect(r.ok).toBe(true); if (r.ok) expect(r.plan.steps.filter((s) => /volume|join|unjoin|sound_mode|select_source/.test(s.service))).toEqual([]);
    }
    const steps = [{ entity: 'media_player.living_room_speaker', action: 'media_player.volume_set', data: { volume_level: 0.6 } }, { entity: 'media_player.living_room_speaker', action: 'media_player.join', data: { group_members: ['media_player.den_speaker'] } }];
    const no = buildPlan(takeSnap(t.home), {}, { steps });
    expect(no).toMatchObject({ ok: true, stored: false }); if (no.ok) expect(no.plan.skipped.map((k) => k.why)).toEqual(Array(2).fill('this changes speaker volume or grouping, which the person did not ask for (set allow_audio_changes only if they did)'));
    expect(brief(plan({ steps, allow_audio_changes: true }))).toEqual(['s1 media_player.volume_set media_player.living_room_speaker allow', 's2 media_player.join media_player.living_room_speaker allow']);
  });
});

describe('relax', () => {
  it('plans only the room scene the house already has: no optional extras', () => {
    expect(brief(plan({ intent: 'relax' }))).toEqual(['s1 scene.turn_on scene.relax_living_room allow']);
  });
});

// Last on purpose: it exhausts this process's write budget for the next minute.
describe('rate limits', () => {
  it('stops at the write rate limit, says which steps did not run, and never retries or works around it', async () => {
    writeFileSync(cfgFile, JSON.stringify({ plan_max_steps: 40 }));
    const ids = [...Array.from({ length: 30 }, (_, i) => `light.strip_segment_${String(i + 1).padStart(3, '0')}`), 'light.bedside', 'light.kitchen', 'light.kitchen_cupboards', 'light.reading_lamp_1', 'switch.coffee_maker'];
    const p = plan({ steps: ids.map((entity) => ({ entity, action: 'turn_on' })) });
    expect(p.steps).toHaveLength(35); expect(p.steps.every((s) => s.gate === 'allow')).toBe(true);
    const res = await run({ plan_id: p.id });
    const status = res.steps.map((s) => s.status); const done = status.filter((x) => x === 'done').length;
    expect(done).toBeGreaterThan(0); expect(done).toBeLessThanOrEqual(30);
    expect(status).toEqual([...Array(done).fill('done'), 'rate_limited', ...Array(35 - done - 1).fill('not_run')]);
    expect(t.mock.calls).toHaveLength(done); expect(res.write_ids).toHaveLength(done); expect(res.status).toBe('partial');
    expect(res.steps[done]!.summary).toMatch(/Rate limited: too many writes/); expect(res.steps.at(-1)!.summary).toBe('Not run: the write rate limit was reached earlier in this plan.');
    expect(lines().filter((l) => l.result === 'rate_limited')).toHaveLength(1); // one attempt was refused; the runner did not keep knocking
    expect(lines().at(-1)).toMatchObject({ action: 'plan.run', note: `plan ${p.id} finished: partial` });
  }, 60000);
});
