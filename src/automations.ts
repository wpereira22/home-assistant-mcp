// Automations: read config, and create/edit/delete behind a diff preview, a confirm token, a backup and the audit log.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import YAML from 'yaml';
import { createTwoFilesPatch } from 'diff';
import { BACKUP_DIR } from './config.js';
import type { HaApi } from './ha/types.js';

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
