import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { type IncomingMessage } from 'node:http';

import { type Request, type RequestHandler } from 'express';
export const requestContext = new AsyncLocalStorage<Map<string, any>>();

export const REQUEST_ID_CONTEXT_KEY = 'requestId';
export const JOB_ID_CONTEXT_KEY = 'jobId';
export const CURRENT_USER_CONTEXT_KEY = 'currentUser';

/**
 * What a request made in the same process (`createAppFetch()`) takes from
 * the request it is made for. The rest, like the CSP nonce, is its own.
 */
const INHERITED_CONTEXT_KEYS = [
  REQUEST_ID_CONTEXT_KEY,
  CURRENT_USER_CONTEXT_KEY,
];

/** The context of the request a request in the same process is made for. */
const parentStores = new WeakMap<IncomingMessage, Map<string, any>>();

/** The request of each context. */
const storeRequests = new WeakMap<
  Map<string, any>,
  IncomingMessage & { ip?: string }
>();

/**
 * Mark `req` as made in this process for the request with `parentStore`.
 * @internal
 */
export function markSubrequest(
  req: IncomingMessage,
  parentStore: Map<string, any>,
) {
  parentStores.set(req, parentStore);
}

/**
 * Whether `req` is made in this process while handling another request,
 * and so runs as the same visitor.
 */
export function isSubrequest(req: IncomingMessage) {
  return parentStores.has(req);
}

/** @internal */
export function getRequestOf(store: Map<string, any>) {
  return storeRequests.get(store);
}

export interface RequestContextOptions {
  getRequestId?: (req: Request) => string | undefined;
}

/**
 * Middleware for setting a `requestId` on the request context.
 */
export function withRequestContext({
  getRequestId = (req) => req.get('X-Request-ID'),
}: RequestContextOptions = {}): RequestHandler {
  return (req, res, next) => {
    const parent = parentStores.get(req);
    const store = new Map<string, any>();
    for (const key of INHERITED_CONTEXT_KEYS) {
      if (parent?.has(key)) {
        store.set(key, parent.get(key));
      }
    }
    if (!store.has(REQUEST_ID_CONTEXT_KEY)) {
      store.set(REQUEST_ID_CONTEXT_KEY, getRequestId(req) || randomUUID());
    }
    storeRequests.set(store, req);
    requestContext.run(store, next);
  };
}

/**
 * Return a value from the request context
 */
export function useRequestContext<T>(key: string): T | undefined {
  return getRequestContextValue<T>(key);
}

function getRequestContextValue<T>(key: string): T | undefined {
  const store = requestContext.getStore();
  if (store) {
    return store.get(key);
  }
}

/**
 * Set a value on the request context
 */
export function setRequestContext<T>(key: string, value: T) {
  const store = requestContext.getStore();
  /* v8 ignore next -- @preserve */
  if (store) {
    store.set(key, value);
  }
}

export function useRequestCounter(key: string) {
  const value = getRequestContextValue<number>(key) || 0;
  const increase = () =>
    setRequestContext(key, (getRequestContextValue<number>(key) || 0) + 1);
  return {
    value,
    increase,
  };
}

/**
 * Obtain the requestId from the current async request context.
 */
export function useRequestId() {
  return useRequestContext<string>(REQUEST_ID_CONTEXT_KEY);
}

export function useJobId(): string | undefined {
  return useRequestContext<string>(JOB_ID_CONTEXT_KEY);
}

export const ANONYMOUS_SESSION_KEY = 'anonymous-session';
export function useAnonymousSession() {
  return useRequestContext<string | undefined>(ANONYMOUS_SESSION_KEY);
}
