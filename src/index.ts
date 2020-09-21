import { requestHandler } from '@sentry/node/dist/handlers';
import { RequestHandler } from 'express';

export function asyncMiddleware(fn: RequestHandler): RequestHandler {
  return (req, res, next) => {
    return Promise.resolve(fn(req, res, next))
      .then((result) => {
        if (
          Array.isArray(result) &&
          (result.length === 2 || result.length === 3) &&
          typeof result[0] === 'number'
        ) {
          const [status, body, headers = {}] = result;
          for (const header in headers) {
            res.setHeader(header, headers[header]);
          }
          res.status(status).send(body);
        } else if (typeof result !== 'undefined') {
          res.send(result);
        }
      })
      .catch(next);
  };
}

export const route = asyncMiddleware;

export * from './context';
export * from './errors';
export * from './validate';
export * from './listen';
export * from './logger';
export * from './postgres';
export * from './redis';
export * from './slack';
