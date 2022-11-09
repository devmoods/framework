import { createNamespace } from 'cls-hooked';
import { type Request, type RequestHandler } from 'express';
import { v4 as uuid } from 'uuid';

const requestContext = createNamespace('@requestContext');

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
    requestContext.run(() => {
      requestContext.set('requestId', requestId);
      next();
    });
  };
}

/**
 * Return a value from the request context
 */
export function useContext<T>(key: string): T | undefined {
  if (requestContext && requestContext.active) {
    return requestContext.get(key);
  }
}

/**
 * @deprecated
 */
export const getContext = useContext;

/**
 * Set a value on the request context
 */
export function setContext<T>(key: string, value: T) {
  if (requestContext && requestContext.active) {
    return requestContext.set(key, value);
  }
}

export function useRequestId() {
  return useContext<string>('requestId');
}

/**
 * @deprecated
 */
export const getRequestId = useRequestId;
