import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';

import { type Request, type RequestHandler } from 'express';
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
    const requestId = getRequestId(req) || randomUUID();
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
