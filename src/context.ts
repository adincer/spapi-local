import type { IncomingHttpHeaders } from 'node:http';
import type { Auth } from './auth.ts';
import type { Clock } from './clock.ts';
import type { Store } from './store.ts';
import type { ParsedRequest } from './validate.ts';

/** What a hand-written operation gets to work with. */
export interface Context {
  store: Store;
  clock: Clock;
  auth: Auth;
  /** Address the client used, for building document links. */
  origin: string;
  caller: string;
  processingMs: number;
}

export interface HandlerRequest extends ParsedRequest {
  headers: IncomingHttpHeaders;
  /** Query parameters the client really sent, without defaults. */
  sent: string[];
}

export interface HandlerResult {
  status: number;
  body?: unknown;
}

export type Handler = (request: HandlerRequest, context: Context) => HandlerResult;
/** Keyed by operation key, for example `orders_2026-01-01.getOrder`. */
export type Handlers = Record<string, Handler>;
