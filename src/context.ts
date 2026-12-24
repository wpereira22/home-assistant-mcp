// Per-request context (who is calling), carried through the SDK with AsyncLocalStorage.
import { AsyncLocalStorage } from 'node:async_hooks';

import type { CardMode } from './config.js';

export interface RequestCtx { client: string; source: 'public' | 'local'; /** this connection's own choice of cards, when it made one */ cards?: CardMode }
export const requestCtx = new AsyncLocalStorage<RequestCtx>();
export const currentCtx = (): RequestCtx => requestCtx.getStore() ?? { client: 'internal', source: 'local' };
