import * as Sentry from '@sentry/node';
import bodyParser from 'body-parser';
import { compose } from 'compose-middleware';
import cookieParser from 'cookie-parser';
import { RequestHandler } from 'express';
import helmet from 'helmet';

import { withRequestContext } from './context';
import { ErrorHandlerOptions, NotFound, errorHandler } from './errors';

export { bodyParser, asyncMiddleware as route };

interface BeforeMiddlewareOptions {
  cookies?: boolean;
}

/**
 * Register middleware that must come before the app routes.
 */
export function before({ cookies = false }: BeforeMiddlewareOptions = {}) {
  return compose(
    [
      Sentry.Handlers.requestHandler(),
      Sentry.Handlers.tracingHandler(),
      helmet(),
      bodyParser.json(),
      cookies && cookieParser(),
      withRequestContext() as any,
    ].filter(Boolean)
  );
}

export interface AfterMiddlewareOptions {
  onError?: ErrorHandlerOptions['onError'];
}

/**
 * Register middlewares that must come after the app routes.
 */
export function after({ onError }: AfterMiddlewareOptions = {}) {
  const notFound: RequestHandler = (req, res, next) => {
    next(NotFound());
  };
  return compose([
    notFound,
    Sentry.Handlers.errorHandler({
      shouldHandleError(error) {
        return process.env.NODE_ENV === 'production';
      },
    }) as any,
    errorHandler({ onError }),
  ]);
}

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
        } else if (typeof result === 'number') {
          res.status(result);
        } else if (typeof result !== 'undefined') {
          res.send(result);
        }
      })
      .catch(next);
  };
}
