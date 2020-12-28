import * as Sentry from '@sentry/node';
import * as Tracing from '@sentry/tracing';
import bodyParser from 'body-parser';
import { compose } from 'compose-middleware';
import { RequestHandler } from 'express';
import helmet from 'helmet';

import { withRequestContext } from './context';
import { NotFound } from './errors';

export { bodyParser, asyncMiddleware as route };

/**
 * Register middleware that must come before the app routes.
 */
export function preMiddlewares() {
  return compose([
    Sentry.Handlers.requestHandler(),
    Sentry.Handlers.tracingHandler(),
    helmet(),
    bodyParser.json(),
    withRequestContext() as any,
  ]);
}

/**
 * Register middlewares that must come after the app routes.
 */
export function postMiddlewares() {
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
