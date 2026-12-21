// Intelligence layer: smart data and previewed actions derived from Home Assistant state.
//   ha_brief            house or room status in plain words            (read)
//   ha_anomalies        ranked flags with evidence and a next step      (read)
//   ha_suggest          scenes and routines suggested from history      (read)
//   ha_plan             an intent or explicit steps -> a previewed plan (changes nothing)
//   ha_plan_run         runs a plan by id, only through executeAction   (the only write here)
//   ha_automation_ideas automations as YAML + diff, never saved here    (read)
// Everything is registered per MCP server object (one per request), so state that must survive lives at module level.
import { z } from 'zod';
import { ResourceTemplate, type McpServer } from '@modelcontextprotocol/server';
import type { Card, Row } from '../cards.js';
import { fail, out } from '../cards.js';
import type { Home } from '../home.js';
import { RO, entityRef, makeTool, type Deps } from '../toolkit.js';
import { KINDS, anomalyText, findAnomalies, type Anomaly, type Severity } from './anomalies.js';
import { autoFlavour, homeBrief, roomBrief, type Flavour } from './brief.js';
import { buildIdeas, ideasText } from './ideas.js';
import { loadHistory, mine, suggestText, type Suggestion } from './patterns.js';
import { INTENTS, buildPlan, planText, runPlan, runText } from './plans.js';
import { findRoom, takeSnap } from './util.js';

/** Resource URIs of the intelligence layer. INTEL_NOTIFY_URIS are the ones worth a resources/updated notification when the home changes. */
export const INTEL_URI = { status: 'ha://intel/status', anomalies: 'ha://intel/anomalies', room: (areaId: string) => `ha://intel/room/${areaId}` };
export const INTEL_NOTIFY_URIS: readonly string[] = [INTEL_URI.status, INTEL_URI.anomalies];
export const INTEL_PROMPTS = ['bedtime', 'leaving', 'arriving', 'weekly_house_check'] as const;

const PREVIEW = { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false };
const RUN = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
const tone = (s: Severity) => (s === 'high' ? 'danger' as const : s === 'medium' ? 'warn' as const : 'info' as const);
const flagRow = (f: Anomaly): Row => ({ label: f.title.slice(0, 90), value: f.severity, sub: f.next.say.slice(0, 120), tone: tone(f.severity), entity_id: f.evidence[0]?.entity_id });
const json = (uri: string, data: unknown) => ({ contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(data) }] });

/** Registers the intelligence tools, resources and prompts. Returns the tool names it added. */
export function registerIntel(server: McpServer, home: Home, deps: Deps = {}): string[] {
  const names: string[] = [];
  const tool = makeTool(server, home, names);

  tool('ha_brief', {
    title: 'House or room briefing',
    description: 'What is going on at home, in sentences that can be read out as is: who is where, what is on, comfort, what is unusual, what probably needs doing. First choice for "what\'s going on?", "how is the house?", "run-down of the living room", and a morning or evening summary. Not for the full problem list (ha_anomalies), the raw entity list (ha_overview) or one device (ha_get_state). Changes nothing. Examples: {}; {room:"Living Room"}; {flavour:"morning"}.',
    input: z.object({
      room: z.string().max(80).optional().describe('Room (area) name for a room briefing, e.g. "Living Room". Omit for the whole home.'),
      area: z.string().max(80).optional().describe('Same as "room" (other tools call it area).'),
      flavour: z.enum(['auto', 'now', 'morning', 'evening']).default('auto').describe('"auto" (default) picks morning, evening or now from the local time. "now" = current state only. "morning" adds overnight leftovers, the to-do list and the calendar. "evening" adds security status and the bedtime routine.'),
    }),
    annotations: RO,
  }, ({ room: room0, area, flavour }) => {
    const room = room0 ?? area;
    const snap = takeSnap(home);
    if (room) {
      const r = findRoom(snap, room); if (!r) return fail(`No room matches "${room}". Rooms: ${snap.rooms.map((x) => x.name).join(', ') || 'none defined in Home Assistant'}.`);
      const b = roomBrief(snap, r, deps); return out(b.text, b.data, b.card);
    }
    const b = homeBrief(snap, deps, flavour === 'auto' ? autoFlavour(snap) : (flavour as Flavour));
    return out(b.text, b.data, b.card);
  });

  tool('ha_anomalies', {
    title: 'What needs attention',
    description: 'Everything that looks wrong in the house, ranked: each item has a severity, a plain explanation, the evidence (entity ids, since when) and one concrete next tool call. First choice for "is anything wrong?", "what\'s offline?", "any batteries to change?", "did I leave anything open?", and when a command did not seem to work. Narrow it with kinds: offline, unresponsive (takes commands, never reacts), open (doors, windows, garage, locks), lights_on_empty, stale_presence, low_battery, stuck_sensor, updates, automations (disabled or never triggered), climate_gap, humidity. Not the general run-down (ha_brief) and not the connection check (ha_health). Changes nothing. Thresholds live in ~/.config/ha-mcp/intel.json. Examples: {}; {kinds:["low_battery"]}; {kinds:["offline","unresponsive"], room:"Garage"}.',
    input: z.object({
      kinds: z.array(z.enum(KINDS)).max(KINDS.length).optional().describe('Only these kinds. Omit for all.'),
      room: z.string().max(80).optional().describe('Only flags about this room.'),
      area: z.string().max(80).optional().describe('Same as "room" (other tools call it area).'),
      min_severity: z.enum(['low', 'medium', 'high']).optional().describe('Hide anything less serious.'),
      limit: z.number().int().min(1).max(30).optional().describe('How many to spell out (default from intel.json, 8); the rest are counted.'),
    }),
    annotations: RO,
  }, ({ kinds, room: room0, area, min_severity, limit }) => {
    const room = room0 ?? area;
    const snap = takeSnap(home);
    const r = room ? findRoom(snap, room) : null;
    if (room && !r) return fail(`No room matches "${room}". Rooms: ${snap.rooms.map((x) => x.name).join(', ')}.`);
    const rep = findAnomalies(snap, { kinds, room: r?.name, min_severity });
    const max = limit ?? snap.cfg.max_flags;
    return out(anomalyText(rep, max), { total: rep.total, by_severity: rep.by_severity, by_kind: rep.by_kind, shown: Math.min(max, rep.total), flags: rep.flags.slice(0, 40) },
      { kind: 'list', title: rep.total ? 'Needs attention' : 'All clear', subtitle: rep.total ? `${rep.by_severity.high} high · ${rep.by_severity.medium} medium · ${rep.by_severity.low} low` : 'Nothing unusual', tone: rep.by_severity.high ? 'danger' : rep.by_severity.medium ? 'warn' : 'ok', rows: rep.flags.slice(0, 12).map(flagRow) });
  });

  tool('ha_suggest', {
    title: 'Suggest scenes and routines from history',
    description: 'Finds things done BY HAND again and again in the last days of Home Assistant history and proposes scenes and routines, with the evidence for each: the same lights at about the same time on several days, things always switched together, what usually happens after arriving or before leaving. Use it for "what do I keep doing by hand?", "suggest a scene", "build me an arrive-home routine". Not for ready-to-save automation YAML (ha_automation_ideas), not for running a routine now (ha_plan). The first call can take several seconds; results are cached for 30 minutes. Changes nothing: each suggestion says how to try it once (ha_plan) and how to keep it (ha_automation_ideas). Examples: {}; {kinds:["arrive"], days:14}.',
    input: z.object({
      days: z.number().int().min(1).max(14).optional().describe('How far back to look (default 7).'),
      kinds: z.array(z.enum(['time_habit', 'together', 'arrive', 'leave'])).max(4).optional(),
      refresh: z.boolean().optional().describe('true = ignore the cache and read the logbook again.'),
    }),
    annotations: RO,
  }, async ({ days, kinds, refresh }) => {
    const snap = takeSnap(home);
    const rep = mine(snap, await loadHistory(snap, days ?? snap.cfg.history_days, refresh));
    if (kinds?.length) rep.suggestions = rep.suggestions.filter((s) => kinds.includes(s.kind));
    return out(suggestText(rep), { count: rep.suggestions.length, suggestions: rep.suggestions.slice(0, 12), quality: rep.quality },
      { kind: 'list', title: 'Suggested routines', subtitle: rep.suggestions.length ? `${rep.suggestions.length} from ${rep.quality.days_with_data} days of history` : rep.quality.note ?? 'No patterns yet', tone: 'info', rows: rep.suggestions.slice(0, 10).map((s) => ({ label: s.title.slice(0, 90), value: s.confidence, sub: `${s.evidence.occurrences} of ${s.evidence.of} ${s.evidence.unit}` })) });
  });

  tool('ha_plan', {
    title: 'Plan a routine (preview)',
    description: `Preview a routine. Turns what the person said into ordered steps (entity, action, why), what is skipped and why, and what needs their confirmation. CHANGES NOTHING: read the plan back, and after the person says go call ha_plan_run with the returned plan_id. Use it for routine phrases and whole-house or mixed requests: ${Object.entries(INTENTS).map(([k, v]) => `${k} (${v})`).join('; ')}. It reuses the house's own goodnight and morning scripts, mode switches and room scenes. For anything else pass explicit "steps". Not for a scene or script the person named (ha_run), or one kind of device in one room or floor (ha_control, which has its own "except"). Never changes speaker volume or grouping unless asked. Examples: {intent:"I'm heading to bed"}; {intent:"everything off", keep_on:"bedroom"}; {intent:"movie time", room:"Living Room"}.`,
    input: z.object({
      intent: z.string().max(300).optional().describe('What the person said, in their words: "I\'m heading to bed", "movie time", "everything off except the bedroom".'),
      steps: z.array(z.object({
        entity: entityRef, action: z.string().min(1).max(80).describe('turn_on, turn_off, toggle, run, activate, pause, play, lock, unlock, open, close, or "domain.service".'),
        data: z.record(z.string(), z.unknown()).optional().describe('Service data, e.g. {"brightness_pct": 30}.'),
        why: z.string().max(200).optional(), optional: z.boolean().optional().describe('true = listed but only run if asked.'),
      })).max(40).optional().describe('Explicit steps, when no known intent fits or the plan comes from a suggestion.'),
      room: z.string().max(80).optional().describe('Room the intent is about ("movie time" in which room).'),
      area: z.string().max(80).optional().describe('Same as "room" (other tools call it area).'),
      keep_on: z.union([z.string().max(120), z.array(z.string().max(120)).max(10)]).optional().describe('Rooms or entities to leave alone, e.g. "bedroom". Pass it whenever the person said "except …", even if the intent text also says it.'),
      except: z.union([z.string().max(120), z.array(z.string().max(120)).max(10)]).optional().describe('Same as "keep_on" (ha_control calls it except).'),
      allow_audio_changes: z.boolean().optional().describe('Only if the person asked to change volume or speaker grouping.'),
    }),
    annotations: PREVIEW,
  }, (a) => {
    if (!a.intent?.trim() && !a.steps?.length) return fail('Give "intent" (what the person said) or explicit "steps".', { intents: Object.keys(INTENTS) });
    const snap = takeSnap(home);
    const { area: areaAlias, except: exceptAlias, ...rest } = a;
    const r = buildPlan(snap, deps, { ...rest, room: rest.room ?? areaAlias, keep_on: rest.keep_on ?? exceptAlias });
    if (!r.ok) return fail(r.error, r.data ?? {});
    const p = r.plan;
    const row = (s: (typeof p.steps)[number]): Row => ({ label: `${s.id}. ${s.label}`.slice(0, 90), value: s.optional ? 'optional' : s.gate === 'confirm' ? 'needs yes' : 'will run', sub: s.why.slice(0, 120), tone: s.gate === 'confirm' ? 'warn' : s.optional ? undefined : 'info', entity_id: s.entity_ids[0] });
    const card: Card = { kind: 'list', title: `Plan: ${p.intent === 'steps' ? 'requested steps' : p.intent}`, subtitle: r.stored ? 'Preview. Nothing has changed.' : 'Nothing to do', tone: p.steps.some((s) => s.gate === 'confirm') ? 'warn' : 'info', rows: p.steps.map(row), chips: p.room ? [p.room] : [], footer: r.stored ? `Run with ha_plan_run · expires ${p.expires_at.slice(11, 16)} UTC` : undefined };
    return out(planText(p, r.stored), {
      status: r.stored ? 'preview' : 'nothing_to_do', changed_nothing: true, plan_id: r.stored ? p.id : null, intent: p.intent, room: p.room, expires_at: p.expires_at,
      steps: p.steps, will_run: p.steps.filter((s) => !s.optional && s.gate === 'allow').map((s) => s.id), needs_confirmation: p.steps.filter((s) => s.gate === 'confirm').map((s) => s.id), optional: p.steps.filter((s) => s.optional).map((s) => s.id),
      skipped: p.skipped, notes: p.notes, suggestions: p.suggestions,
    }, card);
  });

  tool('ha_plan_run', {
    title: 'Run a previewed plan',
    description: 'Runs a plan from ha_plan by its plan_id, once the person has agreed to it. Steps run in order through the normal write path (safety rules, rate limits, audit log), each re-checked against the current state of the house. Steps on locks, garage doors, the alarm, sirens or cameras, and any single step that would change more than 25 entities, are NEVER run here: they come back as needs_confirmation with their own confirm_token and the exact follow-up call, for the person to approve one at a time. Optional steps run only if listed in include_optional. Returns the write ids so the whole plan can be undone with ha_undo. A plan runs once and expires after 10 minutes. Example: {plan_id:"<the plan_id ha_plan returned>"}.',
    input: z.object({
      plan_id: z.string().min(8).max(80).describe('The plan_id from ha_plan, unchanged.'),
      include_optional: z.array(z.string().max(8)).max(40).optional().describe('Ids of optional steps the person asked for, e.g. ["s4"].'),
      only: z.array(z.string().max(8)).max(40).optional().describe('Run just these step ids (naming an optional step here includes it).'),
      dry_run: z.boolean().optional().describe('true = re-check the plan against the house now and report, changing nothing (the plan stays valid).'),
    }),
    annotations: RUN,
  }, async (a) => {
    const r = await runPlan(home, a);
    if (!r.ok) return fail(`Not run: ${r.error}.`);
    const res = r.result;
    const rows: Row[] = res.steps.map((s) => ({ label: `${s.step}. ${s.label}`.slice(0, 90), value: s.status.replace(/_/g, ' '), sub: s.summary.slice(0, 140), entity_id: s.entities[0], tone: s.status === 'done' || s.status === 'would_run' ? 'ok' : s.status === 'needs_confirmation' || s.status === 'unconfirmed' ? 'warn' : s.status === 'skipped' ? 'info' : 'danger' }));
    const card: Card = res.needs_confirmation.length && !res.write_ids.length
      ? { kind: 'confirm', title: 'Confirmation needed', subtitle: 'These steps were not run. Approve each one in chat.', tone: 'warn', rows, footer: 'Nothing sensitive has changed.' }
      : { kind: 'action', title: res.status === 'dry_run' ? 'Plan check (nothing changed)' : `Plan ${res.status.replace(/_/g, ' ')}`, tone: res.status === 'done' ? 'ok' : res.status === 'dry_run' ? 'info' : 'warn', rows, chips: [res.intent], footer: res.write_ids.join(' ') };
    const o = out(runText(res), { ...res, requires_confirmation: res.needs_confirmation.length > 0 }, card, { isError: res.status === 'failed' });
    o.structuredContent.ok = res.status !== 'failed';
    return o;
  });

  tool('ha_automation_ideas', {
    title: 'Automation ideas (as diffs)',
    description: 'Drafts the automations the house itself suggests, each as complete YAML with a diff against what exists, validated by Home Assistant: fixes for what ha_anomalies found (lights left on in empty rooms, batteries, offline devices, things left open, silent presence) and habits ha_suggest found. Use it for "what should I automate?" and "turn that habit into an automation". It takes no description: for an automation the person describes, write the config yourself and call ha_automation_save. It NEVER saves: show the person the diff, then pass that idea\'s yaml to ha_automation_save, which previews again and needs their yes. Examples: {}; {focus:"patterns", days:14}.',
    input: z.object({
      focus: z.enum(['all', 'anomalies', 'patterns']).default('all').describe('"patterns" reads history (slow the first time).'),
      limit: z.number().int().min(1).max(8).default(4),
      days: z.number().int().min(1).max(14).optional().describe('History range for patterns (default 7).'),
    }),
    annotations: RO,
  }, async ({ focus, limit, days }) => {
    const snap = takeSnap(home);
    const rep = findAnomalies(snap);
    let sug: Suggestion[] = []; let note: string | null = null;
    if (focus !== 'anomalies') { const m = mine(snap, await loadHistory(snap, days ?? snap.cfg.history_days)); sug = m.suggestions; note = m.quality.note; }
    const ideas = await buildIdeas(snap, rep, sug, limit, focus !== 'patterns');
    return out(ideasText(ideas, note), { count: ideas.length, saved: false, ideas, history_note: note },
      { kind: 'diff', title: ideas.length ? `${ideas.length} automation idea${ideas.length === 1 ? '' : 's'}` : 'No automation ideas', subtitle: 'Drafts only. Nothing is saved.', tone: 'info', diff: ideas.map((x) => `# ${x.title}\n${x.diff || '(already in place)'}`).join('\n\n').slice(0, 8000) });
  });

  // ---------- resources ----------
  server.registerResource('intel-status', INTEL_URI.status, { title: 'House status (plain words)', description: 'The ha_brief briefing for the whole home: text plus the facts behind it. Updates as the home changes.', mimeType: 'application/json' },
    async (uri) => { const snap = takeSnap(home); const b = homeBrief(snap, deps); return json(uri.href, { text: b.text, ...b.data }); });
  server.registerResource('intel-anomalies', INTEL_URI.anomalies, { title: 'What needs attention', description: 'The ranked ha_anomalies flags with evidence and next steps. Updates as the home changes.', mimeType: 'application/json' },
    async (uri) => { const snap = takeSnap(home); const rep = findAnomalies(snap); return json(uri.href, { text: anomalyText(rep, snap.cfg.max_flags), total: rep.total, by_severity: rep.by_severity, by_kind: rep.by_kind, flags: rep.flags.slice(0, 40) }); });
  server.registerResource('intel-room', new ResourceTemplate('ha://intel/room/{area_id}', {
    list: async () => ({ resources: takeSnap(home).rooms.map((r) => ({ uri: INTEL_URI.room(r.id), name: `intel-room-${r.id}`, title: `${r.name} briefing`, mimeType: 'application/json' })) }),
    complete: { area_id: (value) => [...home.ha.areas.keys()].filter((k) => k.startsWith(value)).slice(0, 30) },
  }), { title: 'Room briefing', description: 'The ha_brief briefing for one room, e.g. ha://intel/room/kitchen.', mimeType: 'application/json' },
  async (uri, vars) => {
    const id = decodeURIComponent(String(Array.isArray(vars.area_id) ? vars.area_id[0] : vars.area_id ?? ''));
    const snap = takeSnap(home); const room = snap.rooms.find((r) => r.id === id); if (!room) throw new Error(`unknown room ${id}`);
    const b = roomBrief(snap, room, deps); return json(uri.href, { text: b.text, ...b.data });
  });

  // ---------- prompts ----------
  const user = (text: string) => ({ messages: [{ role: 'user' as const, content: { type: 'text' as const, text } }] });
  const FLOW = 'Read me the plan in two or three plain sentences (what will run, what needs my yes, what you left alone) and wait for my go. Then call ha_plan_run with the plan_id. If a step comes back needs_confirmation, ask me about that one item on its own and only then make the follow-up call it names; never confirm for me. Finish with what changed, what is still on, and that ha_undo with the write ids reverses it. Leave speaker volume and grouping alone.';
  server.registerPrompt('bedtime', { title: 'Bedtime (planned)', description: 'Preview the bedtime routine, then run it on my go.', argsSchema: z.object({ keep_on: z.string().optional().describe('Anything to leave on, e.g. "bedroom lamp"') }) },
    ({ keep_on }) => user(`I'm heading to bed. Call ha_plan with intent "I'm heading to bed"${keep_on ? ` and keep_on "${keep_on}"` : ''}. ${FLOW}`));
  server.registerPrompt('leaving', { title: 'Leaving (planned)', description: 'Preview what to switch off and secure before I go, then run it on my go.' },
    () => user(`I'm leaving the house. Call ha_plan with intent "I'm leaving". Tell me which doors, locks or garage would need my yes. ${FLOW}`));
  server.registerPrompt('arriving', { title: 'Arriving (planned)', description: 'Welcome-home lighting for the time of day, previewed first.' },
    () => user(`I just got home. Call ha_plan with intent "I'm home", and ha_brief for anything I should know (keep it to two sentences). ${FLOW}`));
  server.registerPrompt('weekly_house_check', { title: 'Weekly house check', description: 'What is broken, what is stale, what could be automated. Changes nothing.' },
    () => user('Do my weekly house check with the Home Assistant tools and change nothing. 1) ha_brief for the state of the house. 2) ha_anomalies with limit 15: group what you find into "fix this week", "keep an eye on" and "tidy up when bored", and for each say what it is, since when, and the one thing to do. 3) ha_suggest with days 7 for habits worth turning into scenes or routines. 4) ha_automation_ideas for the two or three automations most worth having, and show me each diff. Do not save, enable, disable or switch anything: end with a short list of what you would do if I say yes.'));
  return names;
}
