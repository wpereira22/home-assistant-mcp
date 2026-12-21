// Live Home Assistant client: one websocket (home-assistant-js-websocket) feeding an in-memory cache of states and
// registries, plus REST for history, logbook, config and camera stills. Reconnects forever; the token is never logged.
import { createConnection, createLongLivedTokenAuth, getStates, getServices, getConfig, type Connection, ERR_INVALID_AUTH } from 'home-assistant-js-websocket';
import type { HaApi, HaArea, HaDevice, HaEntityReg, HaFloor, HaLabel, HaServiceDef, HaState, RestResult, StateListener } from './types.js';

export interface HaClientOptions { url: string; token: string; log?: (m: string) => void }

export class HaClient implements HaApi {
  connected = false;
  haVersion: string | null = null;
  config: Record<string, any> | null = null;
  states = new Map<string, HaState>();
  areas = new Map<string, HaArea>();
  floors = new Map<string, HaFloor>();
  devices = new Map<string, HaDevice>();
  entityReg = new Map<string, HaEntityReg>();
  labels = new Map<string, HaLabel>();
  services: Record<string, Record<string, HaServiceDef>> = {};
  registryRev = 0;

  private conn: Connection | null = null;
  private stateListeners = new Set<StateListener>();
  private registryListeners = new Set<() => void>();
  private stopped = false;
  private regTimer: NodeJS.Timeout | null = null;
  private svcTimer: NodeJS.Timeout | null = null;
  private log: (m: string) => void;

  constructor(private opts: HaClientOptions) { this.log = opts.log ?? (() => {}); }

  async start(): Promise<void> {
    void this.connectLoop();
  }

  private async connectLoop(): Promise<void> {
    let delay = 2000;
    while (!this.stopped && !this.conn) {
      try {
        const auth = createLongLivedTokenAuth(this.opts.url, this.opts.token);
        const conn = await createConnection({ auth, setupRetry: 0 });
        this.conn = conn;
        this.haVersion = conn.haVersion;
        conn.addEventListener('ready', () => { this.connected = true; this.log('ha: websocket reconnected'); void this.loadAll(); });
        conn.addEventListener('disconnected', () => { this.connected = false; this.log('ha: websocket disconnected, retrying'); });
        conn.addEventListener('reconnect-error', (_c: unknown, err: unknown) => { if (err === ERR_INVALID_AUTH) this.log('ha: token rejected (invalid auth)'); });
        await conn.subscribeEvents((ev: any) => this.onStateChanged(ev), 'state_changed');
        for (const t of ['area_registry_updated', 'device_registry_updated', 'entity_registry_updated', 'floor_registry_updated', 'label_registry_updated']) {
          await conn.subscribeEvents(() => this.scheduleRegistryReload(), t).catch(() => {});
        }
        for (const t of ['service_registered', 'service_removed']) await conn.subscribeEvents(() => this.scheduleServicesReload(), t).catch(() => {});
        await conn.subscribeEvents(() => { void this.loadConfig(); }, 'core_config_updated').catch(() => {});
        await this.loadAll();
        this.connected = true;
        this.log(`ha: connected to Home Assistant ${this.haVersion} (${this.states.size} entities, ${this.areas.size} areas, ${this.devices.size} devices)`);
      } catch (e) {
        const code = typeof e === 'number' ? e : (e as Error)?.message;
        this.log(`ha: connect failed (${code === ERR_INVALID_AUTH ? 'invalid auth' : String(code).slice(0, 120)}); retry in ${Math.round(delay / 1000)}s`);
        await new Promise((r) => setTimeout(r, delay));
        delay = Math.min(delay * 2, 60000);
      }
    }
  }

  stop(): void {
    this.stopped = true;
    if (this.regTimer) clearTimeout(this.regTimer);
    if (this.svcTimer) clearTimeout(this.svcTimer);
    try { this.conn?.close(); } catch { /* already closed */ }
    this.conn = null; this.connected = false;
  }

  private async loadConfig(): Promise<void> { try { this.config = (await getConfig(this.conn!)) as any; } catch { /* keep the old one */ } }
  private async loadAll(): Promise<void> {
    const conn = this.conn!;
    const states = await getStates(conn);
    const next = new Map<string, HaState>();
    for (const s of states as HaState[]) next.set(s.entity_id, s);
    this.states = next;
    await Promise.all([this.loadRegistries(), this.loadServices(), this.loadConfig()]);
  }
  private async loadServices(): Promise<void> { try { this.services = (await getServices(this.conn!)) as any; } catch { /* keep */ } }
  private async loadRegistries(): Promise<void> {
    const conn = this.conn!;
    const list = async <T>(type: string): Promise<T[]> => { try { return await conn.sendMessagePromise<T[]>({ type }); } catch { return []; } };
    const [areas, floors, devices, ents, labels] = await Promise.all([
      list<HaArea>('config/area_registry/list'), list<HaFloor>('config/floor_registry/list'), list<HaDevice>('config/device_registry/list'),
      list<HaEntityReg>('config/entity_registry/list'), list<HaLabel>('config/label_registry/list'),
    ]);
    this.areas = new Map(areas.map((a) => [a.area_id, a]));
    this.floors = new Map(floors.map((f) => [f.floor_id, f]));
    this.devices = new Map(devices.map((d) => [d.id, d]));
    this.entityReg = new Map(ents.map((e) => [e.entity_id, e]));
    this.labels = new Map(labels.map((l) => [l.label_id, l]));
    this.registryRev++;
    for (const l of this.registryListeners) { try { l(); } catch { /* listener error */ } }
  }
  private scheduleRegistryReload(): void {
    if (this.regTimer) return;
    this.regTimer = setTimeout(() => { this.regTimer = null; if (this.conn && this.connected) void this.loadRegistries(); }, 1500);
  }
  private scheduleServicesReload(): void {
    if (this.svcTimer) return;
    this.svcTimer = setTimeout(() => { this.svcTimer = null; if (this.conn && this.connected) void this.loadServices(); }, 3000);
  }

  private onStateChanged(ev: any): void {
    const d = ev?.data; if (!d || typeof d.entity_id !== 'string') return;
    const prev = this.states.get(d.entity_id) ?? null;
    const next: HaState | null = d.new_state ?? null;
    if (next) this.states.set(d.entity_id, next); else this.states.delete(d.entity_id);
    if (!prev || !next) { this.registryRev++; }
    for (const l of this.stateListeners) { try { l(d.entity_id, next, prev); } catch { /* listener error */ } }
  }

  onState(l: StateListener): () => void { this.stateListeners.add(l); return () => this.stateListeners.delete(l); }
  onRegistry(l: () => void): () => void { this.registryListeners.add(l); return () => this.registryListeners.delete(l); }

  private need(): Connection {
    if (!this.conn || !this.connected) throw new Error('Home Assistant is not reachable right now (websocket down); try again shortly');
    return this.conn;
  }

  async callService(domain: string, service: string, data: Record<string, any> = {}, target?: Record<string, any>, returnResponse = false): Promise<any> {
    const msg: Record<string, any> = { type: 'call_service', domain, service, service_data: data };
    if (target && Object.keys(target).length) msg.target = target;
    if (returnResponse) msg.return_response = true;
    return this.need().sendMessagePromise(msg as any);
  }
  ws<T = any>(msg: Record<string, any>): Promise<T> { return this.need().sendMessagePromise<T>(msg as any); }
  /** First message of a subscription, then unsubscribe (weather forecasts are only offered as a subscription). */
  subscribeOnce<T = any>(msg: Record<string, any>, timeoutMs = 10000): Promise<T> {
    const conn = this.need();
    return new Promise<T>((resolve, reject) => {
      let unsub: (() => Promise<void>) | null = null; let done = false;
      const finish = (fn: () => void) => { if (done) return; done = true; clearTimeout(timer); if (unsub) void unsub().catch(() => {}); fn(); };
      const timer = setTimeout(() => finish(() => reject(new Error(`timed out waiting for ${msg.type}`))), timeoutMs);
      conn.subscribeMessage<T>((m) => finish(() => resolve(m)), msg as any, { resubscribe: false })
        .then((u) => { unsub = u; if (done) void u().catch(() => {}); }, (e) => finish(() => reject(e)));
    });
  }

  async rest(method: string, path: string, body?: unknown, opts: { binary?: boolean; timeoutMs?: number } = {}): Promise<RestResult> {
    const res = await fetch(`${this.opts.url}${path}`, {
      method,
      headers: { authorization: `Bearer ${this.opts.token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(opts.timeoutMs ?? 20000),
    });
    const contentType = res.headers.get('content-type') || '';
    const out: RestResult = { status: res.status, ok: res.ok, contentType };
    if (opts.binary && res.ok) { out.buffer = Buffer.from(await res.arrayBuffer()); return out; }
    const text = await res.text();
    out.text = text;
    if (contentType.includes('json')) { try { out.json = JSON.parse(text); } catch { /* leave as text */ } }
    return out;
  }
}
