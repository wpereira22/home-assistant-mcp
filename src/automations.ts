// Automations: read config, and create/edit/delete behind a diff preview, a confirm token, a backup and the audit log.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import YAML from 'yaml';
import { createTwoFilesPatch } from 'diff';
import { BACKUP_DIR } from './config.js';
import type { HaApi } from './ha/types.js';
import { verdictFor } from './actions.js';
import { idsInData } from './safety.js';
import type { EntityView, Home } from './home.js';

export const toYaml = (o: unknown) => YAML.stringify(o, { lineWidth: 120 }).trimEnd() + '\n';
export function parseConfig(input: { config?: Record<string, any>; yaml?: string }): Record<string, any> {
  let c: any = input.config;
  if (!c && input.yaml) { try { c = YAML.parse(input.yaml); } catch (e) { throw new Error(`YAML does not parse: ${(e as Error).message.split('\n')[0]}`); } }
  if (Array.isArray(c) && c.length === 1) c = c[0];
  if (!c || typeof c !== 'object' || Array.isArray(c)) throw new Error('give one automation as "config" (object) or "yaml" (text)');
  return c;
}

/** HA accepts both spellings; store the modern plural keys so diffs stay stable. */
export function normalize(c: Record<string, any>): Record<string, any> {
  const o: Record<string, any> = { ...c };
  for (const [old, cur] of [['trigger', 'triggers'], ['condition', 'conditions'], ['action', 'actions']] as const) {
    if (o[cur] === undefined && o[old] !== undefined) { o[cur] = o[old]; }
    delete o[old];
  }
  for (const k of ['triggers', 'conditions', 'actions']) if (o[k] !== undefined && !Array.isArray(o[k])) o[k] = [o[k]];
  if (o.conditions === undefined) o.conditions = [];
  if (!o.mode) o.mode = 'single';
  const ordered: Record<string, any> = {};
  for (const k of ['id', 'alias', 'description', 'triggers', 'conditions', 'actions', 'mode']) if (o[k] !== undefined) ordered[k] = o[k];
  for (const k of Object.keys(o)) if (!(k in ordered)) ordered[k] = o[k];
  return ordered;
}

export function checkShape(c: Record<string, any>): string[] {
  const errs: string[] = [];
  if (!c.alias || typeof c.alias !== 'string') errs.push('alias (a name) is required');
  if (!Array.isArray(c.triggers) || !c.triggers.length) errs.push('at least one trigger is required');
  if (!Array.isArray(c.actions) || !c.actions.length) errs.push('at least one action is required');
  if (c.mode && !['single', 'restart', 'queued', 'parallel'].includes(c.mode)) errs.push('mode must be single, restart, queued or parallel');
  return errs;
}

/** Ask Home Assistant itself to validate the trigger/condition/action blocks. */
export async function validateWithHa(ha: HaApi, c: Record<string, any>): Promise<string[]> {
  try {
    const r: any = await ha.ws({ type: 'validate_config', triggers: c.triggers, conditions: c.conditions ?? [], actions: c.actions });
    const errs: string[] = [];
    for (const k of ['triggers', 'conditions', 'actions']) if (r?.[k] && r[k].valid === false) errs.push(`${k}: ${String(r[k].error).slice(0, 300)}`);
    return errs;
  } catch (e) { return [`could not validate with Home Assistant: ${String((e as any)?.message ?? e).slice(0, 200)}`]; }
}

export async function getAutomationConfig(ha: HaApi, id: string): Promise<Record<string, any> | null> {
  const r = await ha.rest('GET', `/api/config/automation/config/${encodeURIComponent(id)}`);
  if (r.status === 404) return null;
  if (!r.ok || !r.json) throw new Error(`could not read automation ${id} (HTTP ${r.status})`);
  return r.json;
}
export async function saveAutomationConfig(ha: HaApi, id: string, config: Record<string, any>): Promise<void> {
  const r = await ha.rest('POST', `/api/config/automation/config/${encodeURIComponent(id)}`, { ...config, id });
  if (!r.ok) throw new Error(`Home Assistant rejected the automation (HTTP ${r.status}): ${String(r.json?.message ?? r.text ?? '').slice(0, 300)}`);
}
export async function deleteAutomationConfig(ha: HaApi, id: string): Promise<void> {
  const r = await ha.rest('DELETE', `/api/config/automation/config/${encodeURIComponent(id)}`);
  if (!r.ok) throw new Error(`Home Assistant refused to delete automation ${id} (HTTP ${r.status})`);
}

export function diffYaml(before: string, after: string, name: string): string {
  if (before === after) return '';
  return createTwoFilesPatch(`${name} (current)`, `${name} (proposed)`, before, after, '', '', { context: 3 }).split('\n').slice(1).join('\n').trimEnd();
}
export function backupAutomation(id: string, yaml: string): string {
  const dir = join(BACKUP_DIR, 'automations');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${id.replace(/[^\w.-]/g, '_')}.${new Date().toISOString().replace(/[:.]/g, '-')}.yaml`);
  writeFileSync(file, yaml, { mode: 0o600 });
  return file;
}
export const newAutomationId = (alias: string) => `${alias.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 40) || 'automation'}_${Date.now().toString(36)}`;

/** Automation entity -> config id (the `id` attribute), for automations created in the UI or through the config API. */
export function automationIndex(ha: HaApi): { entity_id: string; id: string | null; alias: string; state: string; last_triggered: string | null; mode: string | null }[] {
  const out = [];
  for (const s of ha.states.values()) {
    if (!s.entity_id.startsWith('automation.')) continue;
    out.push({ entity_id: s.entity_id, id: s.attributes?.id != null ? String(s.attributes.id) : null, alias: String(s.attributes?.friendly_name ?? s.entity_id), state: s.state, last_triggered: s.attributes?.last_triggered ?? null, mode: s.attributes?.mode ?? null });
  }
  return out.sort((a, b) => a.alias.localeCompare(b.alias));
}

/** Every entity id a config names, anywhere in it. */
export const namesIn = (c: Record<string, any>): string[] => idsInData(c).filter((x) => !['alias', 'description'].includes(x));
/** Does it use what started it (trigger.event, trigger.to_state…)? Started by hand there is no such thing. Blueprints for remotes, knobs and cubes nearly always do, and their steps are not visible here. */
export const readsTrigger = (c: Record<string, any>): boolean => !!c.use_blueprint || /"condition":"trigger"/.test(JSON.stringify([c.actions, c.conditions])) || /\btrigger\.(event|to_state|from_state|payload|payload_json|topic|json|data|query|entity_id|slots)\b/.test(JSON.stringify([c.actions ?? c.action, c.variables ?? null]));

/**
 * What a person should hear before saying yes to an automation: each action that this server would ask about, or refuse,
 * if it were called directly. Saved automations run on their own, so this is the only moment anyone is asked.
 */
export function reviewAutomation(home: Home, c: Record<string, any>): string[] {
  const out = new Set<string>(); let budget = 3000;
  const list = (v: unknown): string[] => (typeof v === 'string' ? v.split(/\s*,\s*/) : Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []);
  const walk = (v: any, depth: number): void => {
    if (budget-- <= 0 || depth > 20 || !v || typeof v !== 'object') return;
    if (Array.isArray(v)) { for (const x of v) walk(x, depth + 1); return; }
    const call = typeof v.action === 'string' ? v.action : typeof v.service === 'string' ? v.service : null;
    if (call !== null) {
      const m = /^([a-z0-9_]+)\.([a-z0-9_]+)$/.exec(call.trim());
      if (!m) out.add(`runs an action chosen by a template (${call.slice(0, 80)}), so what it does cannot be checked`);
      else {
        const data = { ...(v.data ?? {}), ...(v.data_template ?? {}) } as Record<string, any>; const target = v.target && typeof v.target === 'object' ? v.target : {};
        const ids = [...new Set([...list(v.entity_id), ...list(data.entity_id), ...list(target.entity_id)])]; delete data.entity_id;
        const unknown = ids.filter((id) => !home.view(id)); if (unknown.length) data.not_in_the_house_now = unknown; // still judged, by their names
        const verdict = verdictFor(home, { domain: m[1]!, service: m[2]!, entities: ids.map((id) => home.view(id)).filter((x): x is EntityView => !!x), data });
        const why = verdict.level === 'confirm' ? verdict.reasons.filter((r) => !r.startsWith('it is night')) : [];
        if (verdict.level === 'deny') out.add(`${call}: ${verdict.reason}, but an automation can still run it`);
        else if (why.length) out.add(`${call}${ids.length ? ` on ${ids.slice(0, 8).join(', ')}` : ''}: ${why.join('; ')}`);
        const wide = ['area_id', 'device_id', 'floor_id', 'label_id'].filter((k) => target[k] !== undefined || data[k] !== undefined);
        if (wide.length && (m[1] === 'homeassistant' || ['lock', 'cover', 'switch', 'siren', 'alarm_control_panel'].includes(m[1]!))) out.add(`${call} on everything in a ${wide.map((k) => k.replace('_id', '')).join(' or ')}, now and later`);
      }
    } else if (v.device_id && typeof v.type === 'string' && ['lock', 'cover', 'alarm_control_panel', 'siren'].includes(String(v.domain))) out.add(`device action "${v.type}" on a ${String(v.domain).replace(/_/g, ' ')}`);
    for (const x of Object.values(v)) walk(x, depth + 1);
  };
  walk(c.actions, 0);
  return [...out].slice(0, 20);
}
