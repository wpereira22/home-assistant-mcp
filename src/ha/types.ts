export interface HaState {
  entity_id: string;
  state: string;
  attributes: Record<string, any>;
  last_changed: string;
  last_updated: string;
}
export interface HaArea { area_id: string; name: string; floor_id?: string | null; aliases?: string[]; labels?: string[]; icon?: string | null }
export interface HaFloor { floor_id: string; name: string; level?: number | null; aliases?: string[] }
export interface HaDevice { id: string; name?: string | null; name_by_user?: string | null; manufacturer?: string | null; model?: string | null; area_id?: string | null; disabled_by?: string | null; labels?: string[] }
export interface HaEntityReg {
  entity_id: string; name?: string | null; original_name?: string | null; device_id?: string | null; area_id?: string | null;
  disabled_by?: string | null; hidden_by?: string | null; entity_category?: string | null; aliases?: string[]; labels?: string[]; platform?: string; unique_id?: string;
}
export interface HaLabel { label_id: string; name: string }
export interface HaServiceDef { name?: string; description?: string; fields?: Record<string, any>; target?: any; response?: { optional?: boolean } }
export interface RestResult { status: number; ok: boolean; json?: any; text?: string; buffer?: Buffer; contentType?: string }

export type StateListener = (entityId: string, next: HaState | null, prev: HaState | null) => void;

/** Everything the server needs from Home Assistant. The real client and the test mock both implement it. */
export interface HaApi {
  connected: boolean;
  haVersion: string | null;
  config: Record<string, any> | null;
  states: Map<string, HaState>;
  areas: Map<string, HaArea>;
  floors: Map<string, HaFloor>;
  devices: Map<string, HaDevice>;
  entityReg: Map<string, HaEntityReg>;
  labels: Map<string, HaLabel>;
  services: Record<string, Record<string, HaServiceDef>>;
  /** Bumped whenever a registry (areas, devices, entities, floors, labels) reloads. */
  registryRev: number;
  start(): Promise<void>;
  stop(): void;
  onState(l: StateListener): () => void;
  onRegistry(l: () => void): () => void;
  callService(domain: string, service: string, data?: Record<string, any>, target?: Record<string, any>, returnResponse?: boolean): Promise<any>;
  ws<T = any>(msg: Record<string, any>): Promise<T>;
  rest(method: string, path: string, body?: unknown, opts?: { binary?: boolean; timeoutMs?: number }): Promise<RestResult>;
  /** Subscribe with a websocket command, take the first message it pushes, unsubscribe. For read-only feeds such as weather/subscribe_forecast. */
  subscribeOnce?<T = any>(msg: Record<string, any>, timeoutMs?: number): Promise<T>;
}
