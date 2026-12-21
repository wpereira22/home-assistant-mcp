// The one view behind every tool: renders the `card` in a tool result's structuredContent (MCP Apps, ui://ha/card.html).
// It may call a few everyday tools for the person (toggle, dim, run a scene, tick a to-do, undo, refresh). It never sends
// confirm or a confirm_token: anything sensitive comes back from the server as a confirmation card, and stays one.
// Drawing is done by ui/ha-cards.js (the shared design system, HACards.render); this file is the MCP Apps bridge:
// it maps the server's card fields onto the renderer's (row.toggle / row.slider / row.button / undo) and routes the
// renderer's onAction(...) back to the same tool calls as before.
import { App } from '@modelcontextprotocol/ext-apps';
import './ha-cards.js';

type Tone = 'ok' | 'warn' | 'danger' | 'info';
interface Bar { pct: number; kind?: string; label?: string; color?: string }
interface Row { label: string; value?: string; sub?: string; on?: boolean; entity_id?: string; tone?: Tone; chip?: string; bar?: Bar; group?: string; many?: boolean; todo?: { list: string; item: string; done: boolean } }
interface Spark { label: string; unit?: string; points: [string, number][]; min?: number; max?: number }
interface Stat { label: string; value: string; sub?: string; tone?: Tone }
interface TimelineItem { at: string; label: string; value?: string; by?: string; tone?: Tone }
interface Card {
  kind: string; title: string; subtitle?: string; tone?: Tone; rows?: Row[]; chips?: string[]; spark?: Spark[]; diff?: string; footer?: string;
  stats?: Stat[]; timeline?: TimelineItem[]; empty?: string; hint?: string; error_code?: string; undo?: string;
}
type OnAction = (type: string, payload: any) => void;
const HACards = (globalThis as any).HACards as { render: (card: any, opts: { onAction?: OnAction; maxRows?: number }) => HTMLElement; applyHostContext: (ctx: any) => void };

const root = document.getElementById('root')!;
const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };
const TOGGLE = /^(light|switch|fan|input_boolean)\./;
const RUN = /^(scene|script)\./;
const MAX_ROWS = 60;
const SHOW_ROWS = 5;
/** Header icon for card kinds the renderer has no icon of its own for. */
const KIND_ICON: Record<string, string> = { error: 'alert', action: 'automation', log: 'activity', timeline: 'activity', diff: 'script', image: 'camera' };
const app = new App({ name: 'Home Assistant card', version: '1.2.0' }, {}, { autoResize: true });
let canCall = false, canMessage = false, canContext = false;
let current: { card?: Card; images: { data: string; mimeType: string }[]; fallback: string } = { images: [], fallback: '' };
let previous: typeof current | null = null;
let notice: { text: string; tone: Tone; undo?: string } | null = null;
type Ctl = { disabled: boolean };
/** The control the person last clicked or changed, so act() can disable it while the call runs. */
let lastControl: Ctl | null = null;

const call = (name: string, args: Record<string, unknown>) => app.callServerTool({ name, arguments: args }) as Promise<any>;
/** Tell the model what the person just did on the card, so it does not keep an out-of-date picture. Best effort. */
const tellModel = (text: string) => { if (canContext) void app.updateModelContext({ content: [{ type: 'text', text }] }).catch(() => {}); };
const cardOf = (res: any): Card | undefined => res?.structuredContent?.card;
const textOf = (res: any): string => String((res?.content ?? []).find((c: any) => c?.type === 'text')?.text ?? '');
/** The design system says "bad" where the server says "danger". */
const toneOf = (t?: Tone): string | undefined => (t === 'danger' ? 'bad' : t);

const dayOf = (iso: string) => { const d = new Date(iso); return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' }); };

/** Replace the rows that have an entity id with their live state (same card, fresh values). */
async function refresh(ids: string[]): Promise<void> {
  const card = current.card; if (!card?.rows || !ids.length) return;
  const res = await call('ha_get_state', { entity: ids.slice(0, 60) });
  const fresh = new Map<string, Row>(); for (const r of cardOf(res)?.rows ?? []) if (r.entity_id) fresh.set(r.entity_id, r);
  card.rows = card.rows.map((r) => { const f = r.entity_id ? fresh.get(r.entity_id) : undefined; return f ? { ...r, value: f.value, on: f.on, chip: f.chip, bar: f.bar, tone: f.tone } : r; });
}

/** Run one everyday tool for the person. A plain success updates the card in place; anything else (a confirmation, an error) is shown as its own card with a way back. */
async function act(btn: Ctl, name: string, args: Record<string, unknown>, what: string, entityId?: string): Promise<void> {
  btn.disabled = true;
  try {
    const res = await call(name, args);
    const sc = res?.structuredContent ?? {};
    const said = `From the card, the person chose: ${what}. Result: ${textOf(res).split('\n')[0]!.slice(0, 300)}`;
    if (sc.status === 'done' && sc.ok !== false && current.card && entityId) {
      notice = { text: sc.verified === false ? `${what}: sent, not confirmed yet` : `${what}: done`, tone: sc.verified === false ? 'warn' : 'ok', undo: sc.actions?.[0]?.write_id };
      await refresh([entityId]).catch(() => {});
      tellModel(said); paint();
    } else {
      if (sc.ok !== false) tellModel(said);
      previous = current; notice = null; show(res, true);
    }
  } catch {
    notice = { text: `${what}: could not reach the server`, tone: 'danger' }; paint();
  }
}

/** The renderer hands every tap back here; each one goes to the same tool call the card has always made. */
const onAction: OnAction = (type, p) => {
  const t: Ctl = lastControl ?? { disabled: false };
  const r = p?.row ?? {};
  switch (type) {
    case 'toggle': {
      const id = r.entity_id as string;
      void act(t, 'ha_control', { entity: id, action: r.on ? 'turn_off' : 'turn_on' }, `${r.on ? 'Turn off' : 'Turn on'} ${r.label}`, id);
      break;
    }
    case 'slider':
      void act(t, 'ha_control', { entity: p.entity_id, action: 'turn_on', brightness_pct: Number(p.value) }, `Set ${r.label} to ${p.value}%`, p.entity_id);
      break;
    case 'todo': {
      const td = r.todo as { list: string; item: string; done: boolean };
      void act(t, 'ha_todo', { list: td.list, action: td.done ? 'reopen' : 'complete', item: td.item }, `${td.done ? 'Reopen' : 'Complete'} "${r.label}"`);
      break;
    }
    case 'undo':
      void act(t, 'ha_undo', { write_id: p.write_id }, 'Undo');
      break;
    case 'button':
      if (current.card?.kind === 'error') {
        // "Which one?" card: tell the model which entity the person meant
        t.disabled = true;
        void app.sendMessage({ role: 'user', content: [{ type: 'text', text: `I meant ${r.label} (${r.entity_id}).` }] }).catch(() => { t.disabled = false; });
      } else void act(t, 'ha_run', { name: p.id }, `Run ${r.label}`);
      break;
  }
};

/** A copy of the card in the renderer's terms. current.card itself is never changed here. */
function adapt(card: Card): any {
  const live = canCall && !(card.kind === 'confirm' || card.kind === 'error');
  const c: any = JSON.parse(JSON.stringify(card));
  c.tone = toneOf(card.tone);
  const icon = card.kind === 'confirm' ? 'alert' : KIND_ICON[card.kind]; if (icon) c.icon = icon;
  c.stats = (card.stats ?? []).slice(0, 6).map((s) => ({ ...s, tone: toneOf(s.tone) }));
  c.chips = (card.chips ?? []).slice(0, 24);
  c.spark = (card.spark ?? []).filter((s) => s.points.length >= 2);
  if (card.kind === 'action' && card.undo && canCall && card.tone !== 'danger') c.undo = { write_id: card.undo }; else delete c.undo;
  delete c.diff; delete c.hint;
  if (card.timeline?.length) {
    c.rows = [];
    c.timeline = card.timeline.slice(0, MAX_ROWS).map((t) => ({ at: t.at, label: t.label, sub: [t.value, t.by ? `by ${t.by}` : ''].filter(Boolean).join(' · ') || undefined }));
  } else {
    c.timeline = [];
    const counts = new Map<string, [number, number]>();
    for (const r of card.rows ?? []) if (r.group) { const n = counts.get(r.group) ?? [0, 0]; n[0]++; if (r.on) n[1]++; counts.set(r.group, n); }
    c.rows = (card.rows ?? []).slice(0, MAX_ROWS).map((r) => {
      const x: any = { ...r, tone: toneOf(r.tone) };
      if (r.group) { const n = counts.get(r.group)!; x.group = `${r.group} · ${card.kind === 'entities' && n[1] ? `${n[1]} on · ${n[0]}` : n[0]}`; }
      const id = r.entity_id;
      if (live && id && !r.many) {
        if (TOGGLE.test(id) && r.chip !== 'offline') x.toggle = true;
        else if (RUN.test(id)) x.button = { id, label: id.startsWith('scene.') ? 'Activate' : 'Run' };
        if (r.bar?.kind === 'brightness' && id.startsWith('light.')) x.slider = { value: Math.round(r.bar.pct), min: 1, max: 100 };
      }
      if (card.kind === 'error' && card.error_code === 'ambiguous_entity' && id && canMessage) x.button = { id, label: 'This one' };
      return x;
    });
  }
  return c;
}

function paint(): void {
  const { card, images, fallback } = current;
  root.replaceChildren();
  if (!card) { root.append(el('div', 'ha-preview', fallback || 'No card for this result.')); return; }
  const live = canCall && !(card.kind === 'confirm' || card.kind === 'error');
  const out = HACards.render(adapt(card), { onAction, maxRows: SHOW_ROWS });
  const box = out.querySelector('.ha-card') as HTMLElement;
  const head = box.querySelector('.ha-head') as HTMLElement;
  const right = head.querySelector('.ha-head-right') as HTMLElement;
  const foot = box.querySelector('.ha-foot');
  const beforeFoot = (n: Node) => box.insertBefore(n, foot);

  // Header tools: Back to the card before an action, Refresh live states
  if (previous) { const b = el('button', 'ha-btn', 'Back'); b.type = 'button'; b.onclick = () => { current = previous!; previous = null; notice = null; paint(); }; right.prepend(b); }
  const ids = (card.rows ?? []).map((r) => r.entity_id).filter((x): x is string => !!x);
  if (canCall && ids.length && !card.timeline?.length && ['entities', 'overview', 'list'].includes(card.kind)) {
    const b = el('button', 'ha-btn', 'Refresh'); b.type = 'button'; b.setAttribute('aria-label', 'Refresh states');
    b.onclick = async () => { b.disabled = true; try { await refresh(ids); notice = null; } catch { notice = { text: 'Could not refresh', tone: 'danger' }; } paint(); };
    right.append(b);
  }

  // Hint and the result of the last tap, right under the header
  const after: HTMLElement[] = [];
  if (card.hint) { const h = el('div', 'ha-hint', card.hint); const t = card.kind === 'error' ? 'bad' : toneOf(card.tone); if (t) h.dataset.tone = t; after.push(h); }
  if (notice) {
    const n = el('div', 'ha-notice'); n.setAttribute('role', 'status'); n.dataset.tone = toneOf(notice.tone)!; n.append(el('span', '', notice.text));
    if (notice.undo && canCall) { const id = notice.undo; const b = el('button', 'ha-btn', 'Undo'); b.type = 'button'; b.onclick = () => void act(b, 'ha_undo', { write_id: id }, 'Undo'); n.append(b); }
    after.push(n);
  }
  head.after(...after);

  // Timeline: day headings, tone dots, and how many earlier events were left out
  if (card.timeline?.length) {
    const items = box.querySelectorAll<HTMLElement>('.ha-tl'); let day = '';
    card.timeline.slice(0, MAX_ROWS).forEach((t, i) => {
      const li = items[i]; if (!li) return;
      const tone = toneOf(t.tone); if (tone) li.dataset.tone = tone;
      const d = dayOf(t.at); if (d && d !== day) { day = d; const g = el('li', 'ha-group', d); g.setAttribute('role', 'presentation'); li.before(g); }
    });
    if (card.timeline.length > MAX_ROWS) box.querySelector('.ha-timeline')?.append(el('li', 'ha-note', `+ ${card.timeline.length - MAX_ROWS} earlier`));
  } else if ((card.rows?.length ?? 0) > MAX_ROWS) {
    (box.querySelector('.ha-more') ?? box.querySelector('.ha-list'))?.after(el('div', 'ha-note', `+ ${card.rows!.length - MAX_ROWS} more`));
  }
  // To-do ticks only work where the card may call tools
  if (!live) box.querySelectorAll<HTMLInputElement>('.ha-check').forEach((x) => { x.disabled = true; });

  // Pictures and diffs, above the footer
  for (const img of images) { const i = el('img', 'ha-shot'); i.src = `data:${img.mimeType};base64,${img.data}`; i.alt = card.title; beforeFoot(i); }
  if (card.diff) {
    const pre = el('pre', 'ha-diff');
    for (const line of card.diff.split('\n')) pre.append(el('span', line.startsWith('+') && !line.startsWith('+++') ? 'add' : line.startsWith('-') && !line.startsWith('---') ? 'del' : line.startsWith('@@') ? 'hunk' : '', line + '\n'));
    beforeFoot(pre);
  }

  // The empty message only when nothing at all was drawn, and only the server's own wording
  const drew = images.length > 0 || !!card.diff || (card.spark ?? []).some((s) => s.points.length >= 2) || !!card.timeline?.length || !!card.rows?.length;
  const empty = box.querySelector('.ha-empty');
  if (drew || !card.empty) empty?.remove();
  else if (!empty) beforeFoot(el('div', 'ha-empty', card.empty));

  root.append(out);
}

function show(result: any, keepPrevious = false) {
  const sc = result?.structuredContent ?? {};
  const images = (result?.content ?? []).filter((c: any) => c?.type === 'image' && typeof c.data === 'string');
  if (!keepPrevious) { previous = null; notice = null; }
  current = { card: sc.card as Card | undefined, images, fallback: textOf(result).slice(0, 400) };
  paint();
}
function theme(ctx: any) {
  if (!ctx) return;
  try { HACards.applyHostContext(ctx); } catch { /* keep defaults */ }
}

// Remember which control fired (capture phase runs before the renderer's own handlers call onAction).
const track = (e: Event) => { const t = (e.target as Element | null)?.closest?.('button, input'); if (t) lastControl = t as HTMLButtonElement | HTMLInputElement; };
root.addEventListener('click', track, true);
root.addEventListener('change', track, true);

app.ontoolresult = (params: any) => show(params);
app.onhostcontextchanged = (ctx: any) => theme(ctx);
app.connect().then(() => {
  theme(app.getHostContext());
  const caps: any = app.getHostCapabilities() ?? {};
  canCall = !!caps.serverTools; canMessage = !!caps.message; canContext = !!caps.updateModelContext;
  if (current.card) paint();
}).catch(() => { root.append(el('div', 'ha-preview', 'Card preview (no host).')); });
