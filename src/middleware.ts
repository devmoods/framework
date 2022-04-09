import * as Sentry from '@sentry/node';
import {
  json as jsonParser,
  urlencoded as urlencodedParser,
} from 'body-parser';
import { compose } from 'compose-middleware';
import cookieParser from 'cookie-parser';
import { RequestHandler } from 'express';
import helmet from 'helmet';

import { withRequestContext } from './context';
import { ErrorHandlerOptions, NotFound } from './errors';

export { urlencodedParser, jsonParser, asyncMiddleware as route };

export interface BeforeMiddlewareOptions {
  cookies?: boolean;
  helmet?: boolean;
  json?: boolean;
}

/**
 * Register middleware that must come before the app routes.
 */
export function before({
  cookies = false,
  helmet: useHelmet = true,
  json: useJson = true,
}: BeforeMiddlewareOptions = {}) {
  return compose(
    [
      Sentry.Handlers.requestHandler(),
      Sentry.Handlers.tracingHandler(),
      useHelmet &&
        helmet({
          contentSecurityPolicy: {
            directives: {
              'img-src': ["'self'", 'data:', 'blob:'],
            },
          },
        }),
      useJson && jsonParser(),
      cookies && cookieParser(),
      withRequestContext() as any,
    ].filter(Boolean)
  );
}

/**
 * Middleware that sends a 404
 *
 * Add this after your routes to send a 404 for all
 * unknown routes.
 */
export function notFound(): RequestHandler {
  return (req, res, next) => {
    next(NotFound(`Could not ${req.method} ${req.path}`));
  };
}

export interface AfterMiddlewareOptions {
  onError?: ErrorHandlerOptions['onError'];
}

/**
 * Register middlewares that must come after the app routes.
 *
 * Currently attaches:
 * - notFound()
 */
export function after() {
  return notFound();
}

/**
 * Alias of `route()`
 */
export function asyncMiddleware(fn: RequestHandler): RequestHandler {
  return (req, res, next) => {
    return Promise.resolve(fn(req, res, next))
      .then((result: any) => {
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
        } else if (typeof result === 'number') {
          res.status(result).end();
        } else if (typeof result !== 'undefined') {
          res.send(result);
        }
      })
      .catch(next);
  };
}
