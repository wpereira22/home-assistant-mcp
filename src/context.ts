// Per-request context (who is calling), carried through the SDK with AsyncLocalStorage.
import { AsyncLocalStorage } from 'node:async_hooks';

export interface RequestCtx { client: string; source: 'public' | 'local'; }
export const requestCtx = new AsyncLocalStorage<RequestCtx>();
export const currentCtx = (): RequestCtx => requestCtx.getStore() ?? { client: 'internal', source: 'local' };
