import { v4 as uuid } from 'uuid';
import { createNamespace } from 'cls-hooked';
import { Request, RequestHandler } from 'express';

const requestContext = createNamespace('@requestContext');

type RequestContextOptions = {
  getRequestId?: (req: Request) => string | undefined;
};

export function withRequestContext({
  getRequestId = (req) => req.headers['X-Request-ID'] as string | undefined,
}: RequestContextOptions = {}): RequestHandler {
  return (req, res, next) => {
    requestContext.bind(req as any);
    requestContext.bind(res as any);

    const requestId = getRequestId(req) || uuid();
    requestContext.run(() => {
      requestContext.set('requestId', requestId);
      next();
    });
  };
}

export function getContext<T>(key: string): T | undefined {
  if (requestContext && requestContext.active) {
    return requestContext.get(key);
  }
}

export function setContext<T>(key: string, value: T) {
  if (requestContext && requestContext.active) {
    return requestContext.set(key, value);
  }
}

export function getRequestId() {
  return getContext<string>('requestId');
}
