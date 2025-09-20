import { AsyncLocalStorage } from 'node:async_hooks';

import { type Request, type RequestHandler } from 'express';
import { v4 as uuid } from 'uuid';

export const requestContext = new AsyncLocalStorage<Map<string, any>>();

export const REQUEST_ID_CONTEXT_KEY = 'requestId';
export const JOB_ID_CONTEXT_KEY = 'jobId';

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
      setRequestContext(REQUEST_ID_CONTEXT_KEY, requestId);
      next();
    });
  };
}

/**
 * Return a value from the request context
 */
export function useRequestContext<T>(key: string): T | undefined {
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
  if (store) {
    store.set(key, value);
  }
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
