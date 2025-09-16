import { AsyncLocalStorage } from 'node:async_hooks';

import { type Request, type RequestHandler } from 'express';
import { v4 as uuid } from 'uuid';

export const requestContext = new AsyncLocalStorage<Map<string, any>>();

const REQUEST_ID = 'requestId';

export interface RequestContextOptions {
  getRequestId?: (req: Request) => string | undefined;
}

/**
 * Middleware for setting a `requestId` on the request context.
 */
export function withRequestContext({
  getRequestId = (req) => req.headers['X-Request-ID'] as string | undefined,
}: RequestContextOptions = {}): RequestHandler {
  return (req, res, next) => {
    const requestId = getRequestId(req) || uuid();
    requestContext.run(new Map(), () => {
      const store = requestContext.getStore();
      if (store) {
        store.set(REQUEST_ID, requestId);
      }
      next();
    });
  };
}

/**
 * Return a value from the request context
 */
export function useContext<T>(key: string): T | undefined {
  const store = requestContext.getStore();
  if (store) {
    return store.get(key);
  }
}

/**
 * Set a value on the request context
 */
export function setContext<T>(key: string, value: T) {
  const store = requestContext.getStore();
  if (store) {
    store.set(key, value);
  }
}

/**
 * Obtain the requestId from the current async request context.
 */
export function useRequestId() {
  return useContext<string>(REQUEST_ID);
}

export const ANONYMOUS_SESSION_KEY = 'anonymous-session';
export function useAnonymousSession() {
  return useContext<string | undefined>(ANONYMOUS_SESSION_KEY);
}
