import * as crypto from 'node:crypto';
import { type ServerResponse, type IncomingMessage } from 'node:http';

import { config } from '@devmoods/config';
import { metrics, startTimer } from '@devmoods/observability';
import cookieParser from 'cookie-parser';
import {
  type NextFunction,
  type RequestHandler,
  type Request,
  type Response,
  json as jsonParser,
  urlencoded as urlencodedParser,
  static as staticMiddleware,
} from 'express';
import helmet from 'helmet';

import { type createAuth } from './auth.js';
import { compose, type Middleware } from './composeMiddleware.js';
import {
  ANONYMOUS_SESSION_KEY,
  requestContext,
  setRequestContext,
  useRequestContext,
  withRequestContext,
} from './context.js';
import {
  csrf,
  doubleCsrfProtection,
  type CsrfMiddlewareOptions,
} from './csrf.js';
import { NotFound } from './errors.js';
import { getLogger } from './logger.js';

export { urlencodedParser, jsonParser };

const logger = getLogger('http');

export { asyncMiddleware as route };

export { compose as composeMiddleware };

type ContentSecurityPolicyDirectiveValue =
  | string
  | ((req: IncomingMessage, res: ServerResponse) => string);

export interface BeforeMiddlewareCSPDirectives {
  'script-src': ContentSecurityPolicyDirectiveValue[];
  'style-src': ContentSecurityPolicyDirectiveValue[];
  'connect-src': ContentSecurityPolicyDirectiveValue[];
  [key: string]: ContentSecurityPolicyDirectiveValue[];
}

export interface BeforeMiddlewareOptions {
  /**
   * Enable cookie parsing
   */
  cookies?: boolean;
  /**
   * Enable helmet security headers
   *
   * https://github.com/helmetjs/helmet
   */
  helmet?: boolean;
  /**
   * Enable JSON body parsing
   */
  json?: boolean;
  /**
   * Enable URL encoded body parsing
   */
  urlencoded?: boolean;
  /**
   * Enable CSRF protection
   */
  csrf?: boolean | CsrfMiddlewareOptions;
  /**
   * Allow unsafe inline scripts
   */
  allowUnsafeInlineScripts?: boolean;
  /**
   * Custom CSP directives
   */
  cspDirectives?: (
    defaults: BeforeMiddlewareCSPDirectives,
  ) => BeforeMiddlewareCSPDirectives;

  /**
   * Auth middleware needs to be available early before request logging happens.
   */
  auth?: ReturnType<typeof createAuth>;
}

const CSP_NONCE_KEY = 'csp-nonce';
export function useCspNonce() {
  /* v8 ignore next -- @preserve */
  return useRequestContext<string>(CSP_NONCE_KEY) ?? '__CSP_NOT_SET__';
}

export interface BeforeMiddleware extends RequestHandler {}

/**
 * Register middleware that must come before the app routes.
 */
export function before({
  cookies = true,
  helmet: useHelmet = true,
  json: useJson = true,
  csrf: useCsrf = false,
  urlencoded: useUrlencoded = false,
  allowUnsafeInlineScripts = false,
  cspDirectives = (x) => x,
  auth,
}: BeforeMiddlewareOptions = {}): BeforeMiddleware {
  const middleware: BeforeMiddleware = compose(
    [
      withRequestContext(),
      startRequestTimer(),
      (cookies || useCsrf) && cookieParser(),
      cookies && setAnonymousCookie(),
      typeof useCsrf === 'object' && useCsrf != null
        ? csrf(useCsrf)
        : useCsrf
          ? csrf()
          : undefined,
      auth && auth.middleware(false),
      logRequestDuration(),
      setCspNonce(),
      useHelmet &&
        helmet({
          contentSecurityPolicy: {
            directives: cspDirectives({
              'default-src': ["'self'"],
              'base-uri': ["'self'"],
              'connect-src': [
                "'self'",
                'ws:',
                '*.sentry.io',
                '*.ingest.sentry.io',
                '*.cdn-apple.com',
              ],
              'font-src': ["'self'", 'https:', 'data:'],
              'form-action': ["'self'"],
              'frame-ancestors': ["'self'"],
              'img-src': ["'self'", 'data:', 'blob:'],
              'object-src': ["'none'"],
              'script-src': [
                "'self'",
                ...(allowUnsafeInlineScripts
                  ? ["'unsafe-inline'"]
                  : [() => `'nonce-${useCspNonce()}'`]),
                '*.cdn-apple.com',
              ],
              'script-src-attr': ["'none'"],
              'style-src': ["'self'", 'https:', "'unsafe-inline'"],
              'upgrade-insecure-requests': [],
            }),
          },
        }),
      useJson && jsonParser(),
      useUrlencoded && urlencodedParser({ extended: true }),
      analyticsProxy(),
    ].filter(Boolean) as Middleware<any, any>[],
  );

  Object.defineProperty(middleware, 'name', {
    value: before.name,
  });

  return middleware;
}

const REQUEST_TIMER_KEY = 'request-timer';

const LOG_REQUEST_FILTERED_PATHS = [
  '/src',
  '/node_modules',
  '/@fs',
  '/@vite',
  '/@react-refresh',
  '/@id',
  '/analytics.js',
];

function isLogFilteredPath(req: Request) {
  return LOG_REQUEST_FILTERED_PATHS.some((p) => req.path.startsWith(p));
}

/**
 * Derive a low-cardinality route label (e.g. `/users/:id`) for metrics.
 * Falls back to `unknown` when no route matched (e.g. 404).
 */
function getRouteLabel(req: Request): string {
  const routePath = req.route?.path;
  if (!routePath) {
    return 'unknown';
  }
  /* c8 ignore next 1 */
  const pattern = Array.isArray(routePath) ? routePath.join('|') : routePath;
  return `${req.baseUrl}${pattern}`;
}

/**
 * Start a timer as early as possible in the middleware chain so the
 * duration reported by `logRequestDuration` includes time spent in
 * upstream middlewares (cookie parsing, CSRF, auth, etc.).
 */
function startRequestTimer(): RequestHandler {
  return function startRequestTimerMiddleware(req, res, next) {
    if (isLogFilteredPath(req)) {
      return next();
    }
    setRequestContext(REQUEST_TIMER_KEY, startTimer());
    next();
  };
}

function logRequestDuration(): RequestHandler {
  return function logRequestDurationMiddleware(req, res, next) {
    const timer = requestContext.getStore()?.get(REQUEST_TIMER_KEY) as
      | ReturnType<typeof startTimer>
      | undefined;
    if (!timer) {
      return next();
    }

    logger.info('http request', {
      method: req.method,
      url: req.originalUrl,
      path: req.path,
      query: req.query,
      ip: req.ip,
      /* v8 ignore start -- @preserve */
      userAgent: req.headers['user-agent'] ?? 'unknown',
      accept: req.headers['accept'] ?? 'unknown',
      host: req.headers['host'] ?? 'unknown',
      referer: req.headers['referer'] ?? 'unknown',
      origin: req.headers['origin'] ?? 'unknown',
      /* v8 ignore end -- @preserve */
    });

    res.on('finish', () => {
      const duration = timer.getDuration();
      const route = getRouteLabel(req);
      logger.info('http response', {
        method: req.method,
        url: req.originalUrl,
        path: req.path,
        route,
        duration,
        status: res.statusCode,
      });

      metrics.distribution('http_request_duration_seconds', duration, {
        method: req.method,
        route,
        status: res.statusCode >= 400 ? 'error' : 'success',
      });
    });

    next();
  };
}

/**
 * Middleware that sends a 404
 *
 * Add this after your routes to send a 404 for all
 * unknown routes.
 */
export function notFound(): RequestHandler {
  return function notFoundMiddleware(req, res, next) {
    next(NotFound(`Could not ${req.method} ${req.path}`));
  };
}

/**
 * Set a CSP nonce for the request
 */
function setCspNonce(): RequestHandler {
  return function setCspNonceMiddleware(req, res, next) {
    setRequestContext(CSP_NONCE_KEY, crypto.randomBytes(16).toString('base64'));
    next();
  };
}

/**
 * Set a session cookie for the request
 */
export function setAnonymousCookie(): RequestHandler {
  return function setAnonymousCookieMiddleware(req, res, next) {
    const cookieName = 'aid';
    let sessionId = req.cookies?.[cookieName];

    // Generate new sessionId if none exists
    if (!sessionId) {
      sessionId = crypto.randomUUID();

      // Set the cookie
      res.cookie(cookieName, sessionId, {
        maxAge: 365 * 24 * 60 * 60 * 1000,
        httpOnly: true,
        secure: process.env.NODE_ENV === 'production',
        sameSite: config.AUTH_COOKIE_SAME_SITE as any,
      });
    }

    // Store sessionId in request context
    setRequestContext(ANONYMOUS_SESSION_KEY, sessionId);

    next();
  };
}

/**
 * In production, we could directly proxy the url
 * to an analytics service from nginx, but in dev
 * we serve a dummy script to avoid 404.
 */
function analyticsProxy(): RequestHandler {
  return function analyticsProxyMiddleware(req, res, next) {
    if (req.originalUrl === '/analytics.js') {
      res.setHeader('Content-type', 'text/javascript');
      res.status(200).end('// no-op analytics proxy');
      return;
    }

    next();
  };
}

/**
 * Register middlewares that must come after the app routes.
 */
export function after(): RequestHandler {
  return compose([notFound()] as Middleware<any, any>[]);
}

type ResponseHeaders = Record<string, string>;

type AnyResponseBody = Record<string, any> | Record<string, any>[] | string;

type HttpResponseCode = number;

type ResponseWrapper<TResponseBody extends AnyResponseBody> =
  | TResponseBody
  | TResponseBody[]
  | HttpResponseCode
  | [HttpResponseCode, TResponseBody]
  | [HttpResponseCode, TResponseBody, ResponseHeaders];

/**
 * Alias of `route()`
 */
export function asyncMiddleware<
  RequestBody,
  RequestQuery extends Record<string, any> = Record<string, any>,
  ResponseBody extends AnyResponseBody = Record<string, any>,
  ParamKeys extends string = string,
>(
  fn: (
    req: Request<
      Record<ParamKeys, string>,
      ResponseBody,
      RequestBody,
      RequestQuery,
      Record<string, any>
    >,
    res: Response<ResponseBody, object>,
    next: NextFunction,
  ) => ResponseWrapper<ResponseBody> | Promise<ResponseWrapper<ResponseBody>>,
): RequestHandler<
  Record<ParamKeys, string>,
  ResponseBody,
  RequestBody,
  RequestQuery
> {
  const handler: RequestHandler<
    Record<ParamKeys, string>,
    ResponseBody,
    RequestBody,
    RequestQuery
  > = (req, res, next) => {
    return Promise.resolve()
      .then(doubleCsrfProtection(req))
      .then(() => fn(req, res, next))
      .then((result) => {
        if (typeof result === 'undefined') {
          return result;
        }
        if (
          Array.isArray(result) &&
          (result.length === 2 || result.length === 3) &&
          typeof result[0] === 'number'
        ) {
          const [status, body, headers = {}] = result;
          for (const header of Object.keys(headers)) {
            res.setHeader(header, headers[header]);
          }
          res.status(status).send(body);
        } else if (typeof result === 'number') {
          res.status(result).end();
        } else {
          // @ts-expect-error custom value
          const successStatus = req.__successStatus;
          if (successStatus != null) {
            res.status(successStatus);
          }
          res.send(result as ResponseBody);
        }
      })
      .catch(next);
  };

  Object.defineProperty(handler, 'name', { value: fn.name });
  return handler;
}

export function withTransaction(wrapper: {
  transaction: (fn: () => Promise<void>) => Promise<void>;
}): RequestHandler {
  return async function withTransactionMiddleware(req, res, next) {
    try {
      await wrapper.transaction(async () => {
        await new Promise<void>((resolve, reject) => {
          const cleanup = () => {
            res.off('finish', onFinish);
            res.off('close', onClose);
            res.off('error', onError);
          };

          const onFinish = () => {
            cleanup();
            if (res.statusCode >= 400) {
              reject(
                new Error(
                  `Request finished with status ${res.statusCode}; rolling back transaction.`,
                ),
              );
              return;
            }
            resolve();
          };

          const onClose = () => {
            cleanup();
            if (!res.writableFinished) {
              reject(new Error('Request closed before the response finished.'));
            }
          };

          const onError = (error: Error) => {
            cleanup();
            reject(error);
          };

          res.once('finish', onFinish);
          res.once('close', onClose);
          res.once('error', onError);
          next();
        });
      });
    } catch (error) {
      /* v8 ignore next -- @preserve */
      if (res.headersSent || res.writableEnded) {
        return;
      }
      next(error);
    }
  };
}

export { staticMiddleware };
