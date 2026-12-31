import { AsyncLocalStorage } from 'node:async_hooks';
import * as crypto from 'node:crypto';
import {
  type IncomingMessage,
  type OutgoingHttpHeaders,
  type ServerResponse,
} from 'node:http';
import * as querystring from 'node:querystring';

import { config } from '@devmoods/config';
import { metrics, startTimer } from '@devmoods/observability';
import { CommitHookError } from '@devmoods/postgres';
import bodyParser from 'body-parser';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import serveStatic from 'serve-static';

import { type createAuth } from './auth.js';
import { hideTemporaryTokens } from './auth/temporaryToken.js';
import { compose, type Middleware } from './composeMiddleware.js';
import {
  ANONYMOUS_SESSION_KEY,
  requestContext,
  setRequestContext,
  useRequestContext,
  withRequestContext,
} from './context.js';
import {
  configureCsrf,
  doubleCsrfProtection,
  enforceCsrf,
  type CsrfMiddlewareOptions,
} from './csrf.js';
import { NotFound } from './errors.js';
import { keepRawBody } from './http/rawBody.js';
import { extractPathname } from './http/request.js';
import {
  type ConnectMiddleware,
  type NextFunction,
  type Request,
  type RequestHandler,
  type Response,
} from './http/types.js';
import { getLogger } from './logger.js';
import { logEnabled } from './logLevel.js';

// The parsers keep the bytes they read, so `createFetchRequest()` and
// `fetchHandler()` can still give the body to a `Request`.

export function jsonParser(
  options?: bodyParser.OptionsJson,
): ConnectMiddleware {
  return bodyParser.json({
    ...options,
    verify: keepRawBody(options?.verify),
  });
}

export function urlencodedParser(
  options?: bodyParser.OptionsUrlencoded,
): ConnectMiddleware {
  return bodyParser.urlencoded({
    ...options,
    verify: keepRawBody(options?.verify),
  });
}

export function rawParser(options?: bodyParser.Options): ConnectMiddleware {
  return bodyParser.raw({ ...options, verify: keepRawBody(options?.verify) });
}

export function staticMiddleware(
  root: string,
  options?: serveStatic.ServeStaticOptions,
): ConnectMiddleware {
  return serveStatic(root, options);
}

const logger = getLogger('http');
const isLogEnabled = logEnabled.get(logger)!;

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
   * Set an `aid` cookie with a random id on requests that have none, and put
   * the id in the request context (`useAnonymousSession()`).
   *
   * Defaults to `cookies`.
   */
  anonymousCookie?: boolean;
  /**
   * Log an `http request` line at info level when a request starts. When
   * false, the line is logged at debug level. The `http response` line
   * stays at info level.
   *
   * Defaults to `true`.
   */
  logRequestStart?: boolean;
  /**
   * Query params to hide in the request log. Their values are logged as
   * `[redacted]`, in both `url` and `query`. The names are not case-sensitive.
   *
   * Replaces the default list. To add to it, spread
   * `DEFAULT_REDACTED_QUERY_PARAMS`. Pass `[]` to log all query params.
   * Tokens from `auth.createTemporaryToken()` are hidden in any case, also in
   * the path.
   *
   * Defaults to `DEFAULT_REDACTED_QUERY_PARAMS`.
   */
  redactQuery?: readonly string[];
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
   *
   * Covers everything that is registered after `before()`, also plain Express
   * handlers and routers. Use `exempt` for requests that need no token, and
   * `strategy: 'fetch-metadata'` to check the `Sec-Fetch-Site` and `Origin`
   * headers in place of a token.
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
   * Serve an empty script at this path, like `'/analytics.js'`. For an
   * analytics script that a proxy in front of the app sends to the analytics
   * service in production: in development, the page then gets no 404.
   * Requests to it are not logged. `false` or `''` turns it off.
   *
   * Defaults to `ANALYTICS_SCRIPT`, read for each request. Off when that is
   * not set.
   */
  analyticsScript?: string | false;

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
 * The query params `before()` hides in the request log when `redactQuery` is
 * not set. OAuth and magic link callbacks have secrets in these.
 */
export const DEFAULT_REDACTED_QUERY_PARAMS: readonly string[] = Object.freeze([
  'code',
  'state',
  'token',
  'access_token',
  'id_token',
  'refresh_token',
]);

/**
 * Register middleware that must come before the app routes.
 */
export function before({
  cookies = true,
  anonymousCookie = cookies,
  logRequestStart = true,
  redactQuery = DEFAULT_REDACTED_QUERY_PARAMS,
  helmet: useHelmet = true,
  json: useJson = true,
  csrf: useCsrf = false,
  urlencoded: useUrlencoded = false,
  allowUnsafeInlineScripts = false,
  cspDirectives = (x) => x,
  analyticsScript,
  auth,
}: BeforeMiddlewareOptions = {}): BeforeMiddleware {
  const redacted = new Set(redactQuery.map((name) => name.toLowerCase()));
  // Not read here: apps call before() when their modules load, which can be
  // before loadConfig()
  const getAnalyticsScript = () => analyticsScript ?? config.ANALYTICS_SCRIPT;
  const middleware: BeforeMiddleware = compose(
    [
      withRequestContext(),
      logResponse(redacted, getAnalyticsScript),
      (cookies || anonymousCookie || useCsrf) && cookieParser(),
      anonymousCookie && setAnonymousCookie(),
      useCsrf && configureCsrf(useCsrf === true ? {} : useCsrf),
      auth && auth.middleware(false),
      logRequest(logRequestStart ? 'info' : 'debug', redacted),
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
              ],
              'script-src-attr': ["'none'"],
              'style-src': ["'self'", 'https:', "'unsafe-inline'"],
              'upgrade-insecure-requests': [],
            }),
          },
        }),
      // After the logging and the security headers, so a 403 gets them too.
      useCsrf && enforceCsrf(),
      useJson && jsonParser(),
      useUrlencoded && urlencodedParser({ extended: true }),
      (useJson || useUrlencoded) && defaultBody(),
      serveEmptyScript(getAnalyticsScript),
    ].filter(Boolean) as Middleware<any, any>[],
  );

  Object.defineProperty(middleware, 'name', {
    value: before.name,
  });

  return middleware;
}

// Express leaves req.body undefined when no body parser took the request.
// Set it to {}, so handlers can read it.
function defaultBody(): RequestHandler {
  return (req, res, next) => {
    req.body ??= {};
    next();
  };
}

const REQUEST_TIMER_KEY = 'request-timer';

const LOG_REQUEST_FILTERED_PATHS = [
  '/src',
  '/node_modules',
  '/@fs',
  '/@vite',
  '/@react-refresh',
  '/@id',
];

function isLogFilteredPath(path: string, analyticsScript: string | false) {
  return (
    path === analyticsScript ||
    LOG_REQUEST_FILTERED_PATHS.some((p) => path.startsWith(p))
  );
}

/**
 * The path without the query string. Not `req.path`, which is relative to
 * the router that has the request, also when `before()` is mounted.
 */
function getFullPath(req: Request): string {
  return extractPathname(req.originalUrl);
}

const REDACTED = '[redacted]';

/** A URL as the request log shows it. */
function getLoggedUrl(url: string, redacted: ReadonlySet<string>): string {
  return hideTemporaryTokens(redactUrl(url, redacted));
}

/**
 * The URL with the values of the `redacted` query params replaced. The other
 * params are kept as they came, so the URL is still the one that was sent.
 * `next` is a URL too: `auth.protect()` puts the page that was asked for there.
 * A `next` inside that one is left as it is, so nesting them costs nothing.
 */
function redactUrl(
  url: string,
  redacted: ReadonlySet<string>,
  isNext = false,
): string {
  const qIndex = url.indexOf('?');
  if (qIndex === -1 || redacted.size === 0) {
    return url;
  }
  const params = url.slice(qIndex + 1).split('&');
  let changed = false;

  for (let i = 0; i < params.length; i++) {
    const param = params[i];
    const eqIndex = param.indexOf('=');
    const name = eqIndex === -1 ? param : param.slice(0, eqIndex);
    // Like the query parser, read `+` as a space and `%63ode` as `code`.
    const decoded =
      name.includes('+') || name.includes('%')
        ? querystring.unescape(name.replaceAll('+', ' '))
        : name;
    if (redacted.has(decoded.toLowerCase())) {
      params[i] = `${name}=${REDACTED}`;
      changed = true;
    } else if (decoded === 'next' && !isNext) {
      const value = querystring.unescape(param.slice(name.length + 1));
      const shown = redactUrl(value, redacted, true);
      if (shown !== value) {
        params[i] = `${name}=${encodeURIComponent(shown)}`;
        changed = true;
      }
    }
  }

  return changed ? `${url.slice(0, qIndex + 1)}${params.join('&')}` : url;
}

function redactQueryValues(
  query: Request['query'],
  redacted: ReadonlySet<string>,
): Record<string, unknown> {
  // Object.entries() is slow on Node 26 for the parser's objects with no
  // prototype. Like it, check each field just before reading it. A getter
  // can hide a later field or change an array we have already read.
  const entries: [string, unknown][] = [];

  for (const name of Object.getOwnPropertyNames(query)) {
    if (Object.prototype.propertyIsEnumerable.call(query, name)) {
      entries.push([name, query[name]]);
    }
  }

  // Reuse the pairs. Object.fromEntries keeps __proto__ as an own field.
  for (const entry of entries) {
    const [name, value] = entry;
    if (redacted.has(name.toLowerCase())) {
      entry[1] = REDACTED;
      continue;
    }

    // `/login?<token>` has the token as a name.
    entry[0] = hideTemporaryTokens(name);
    entry[1] = Array.isArray(value)
      ? value.map((item) => shownQueryValue(name, item, redacted))
      : shownQueryValue(name, value, redacted);
  }
  return Object.fromEntries(entries);
}

function shownQueryValue(
  name: string,
  value: unknown,
  redacted: ReadonlySet<string>,
) {
  // A middleware before `before()` can put anything in the query.
  return typeof value === 'string'
    ? hideTemporaryTokens(
        name === 'next' ? redactUrl(value, redacted, true) : value,
      )
    : value;
}

/**
 * Derive a low-cardinality route label (e.g. `/users/:id`) for metrics.
 * Falls back to `unknown` when no route matched (e.g. 404).
 */
function getRouteLabel(req: Request): string {
  return req.route?.fullPath ?? 'unknown';
}

/**
 * Start a timer as early as possible in the middleware chain, so the
 * duration includes the time spent in the middlewares before the routes
 * (cookie parsing, CSRF, auth, etc.).
 *
 * The `http response` line is logged on `close`, so it is also logged when
 * a middleware after this one fails, or the client goes away first.
 */
function logResponse(
  redacted: ReadonlySet<string>,
  getAnalyticsScript: () => string | false,
): RequestHandler {
  return function logResponseMiddleware(req, res, next) {
    const path = getFullPath(req);
    if (isLogFilteredPath(path, getAnalyticsScript())) {
      return next();
    }
    const timer = startTimer();
    setRequestContext(REQUEST_TIMER_KEY, timer);

    // 'close' can come from the socket, so keep the request context for the
    // log line.
    res.once(
      'close',
      AsyncLocalStorage.bind(() => {
        const duration = timer.getDuration();
        const route = getRouteLabel(req);
        const finished = res.writableFinished;
        if (isLogEnabled('info')) {
          logger.info('http response', {
            method: req.method,
            url: getLoggedUrl(req.originalUrl, redacted),
            path: hideTemporaryTokens(path),
            route,
            duration,
            // Node's default 200 is not a response the client got
            status: res.headersSent ? res.statusCode : undefined,
            ...(finished ? {} : { aborted: true }),
          });
        }

        // Not for responses cut off before the end, like event streams
        if (finished) {
          metrics.distribution('http_request_duration_seconds', duration, {
            method: req.method,
            route,
            status: res.statusCode >= 400 ? 'error' : 'success',
          });
        }
      }),
    );
    next();
  };
}

/**
 * Log the `http request` line. After auth, so the log context has the user.
 */
function logRequest(
  level: 'info' | 'debug',
  redacted: ReadonlySet<string>,
): RequestHandler {
  return function logRequestMiddleware(req, res, next) {
    if (
      !requestContext.getStore()?.has(REQUEST_TIMER_KEY) ||
      !isLogEnabled(level)
    ) {
      return next();
    }

    logger[level]('http request', {
      method: req.method,
      url: getLoggedUrl(req.originalUrl, redacted),
      path: hideTemporaryTokens(getFullPath(req)),
      query: redactQueryValues(req.query, redacted),
      ip: req.ip,
      /* v8 ignore start -- @preserve */
      userAgent: req.headers['user-agent'] ?? 'unknown',
      accept: req.headers['accept'] ?? 'unknown',
      host: req.headers['host'] ?? 'unknown',
      referer: getLoggedUrl(req.headers['referer'] ?? 'unknown', redacted),
      origin: req.headers['origin'] ?? 'unknown',
      /* v8 ignore end -- @preserve */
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
    // The message is logged too
    const path = hideTemporaryTokens(req.path);
    next(NotFound(`Could not ${req.method} ${path}`));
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
        sameSite: config.AUTH_COOKIE_SAME_SITE,
      });
    }

    // Store sessionId in request context
    setRequestContext(ANONYMOUS_SESSION_KEY, sessionId);

    next();
  };
}

/**
 * Send an empty script for the path, see `analyticsScript` in `before()`.
 */
function serveEmptyScript(getPath: () => string | false): RequestHandler {
  return function serveEmptyScriptMiddleware(req, res, next) {
    const path = getPath();
    if (path && getFullPath(req) === path) {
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
 * The params of a route() handler. Keys like 'id' give string values, as
 * for /:id. An object type gives the params as they are, for example
 * { path: string[] } for /*path. With no type they are what Express gives
 * any handler: string | string[], since a *name wildcard is a list.
 */
export type RouteParams<
  Params extends string | Record<string, string | string[]>,
  // [Params] so a union of keys ('a' | 'b') gives one record with both.
> = [Params] extends [string]
  ? string extends Params
    ? Request['params']
    : Record<Params, string>
  : Params;

/**
 * Alias of `route()`
 */
export function asyncMiddleware<
  RequestBody,
  RequestQuery extends Record<string, any> = Record<string, any>,
  ResponseBody extends AnyResponseBody = Record<string, any>,
  Params extends string | Record<string, string | string[]> = string,
>(
  fn: (
    req: Request<RouteParams<Params>, ResponseBody, RequestBody, RequestQuery>,
    res: Response<ResponseBody>,
    next: NextFunction,
  ) => ResponseWrapper<ResponseBody> | Promise<ResponseWrapper<ResponseBody>>,
): RequestHandler<
  RouteParams<Params>,
  ResponseBody,
  RequestBody,
  RequestQuery
> {
  const handler: RequestHandler<
    RouteParams<Params>,
    ResponseBody,
    RequestBody,
    RequestQuery
  > = (req, res, next) => {
    // `before()` has checked it, but something in between can have changed the
    // method or the CSRF options.
    return Promise.resolve()
      .then(doubleCsrfProtection(req))
      .then(() => fn(req, res, next))
      .then((result) => {
        if (
          typeof result === 'undefined' ||
          (result as unknown) === res ||
          res.headersSent ||
          res.writableEnded
        ) {
          return;
        }
        if (
          Array.isArray(result) &&
          (result.length === 2 || result.length === 3) &&
          typeof result[0] === 'number' &&
          Number.isInteger(result[0]) &&
          result[0] >= 100 &&
          result[0] <= 599 &&
          (result.length === 2 ||
            (typeof result[2] === 'object' &&
              result[2] !== null &&
              !Array.isArray(result[2])))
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

class RequestRollback extends Error {}

interface HeldResponse {
  endArgs: unknown[];
  statusCode: number;
  headers: OutgoingHttpHeaders;
}

function snapshotHeaders(res: Response): OutgoingHttpHeaders {
  const snapshot: OutgoingHttpHeaders = {};

  for (const [name, value] of Object.entries(res.getHeaders())) {
    snapshot[name] = Array.isArray(value) ? [...value] : value;
  }
  return snapshot;
}

function replaceHeaders(res: Response, headers: OutgoingHttpHeaders) {
  for (const name of res.getHeaderNames()) {
    res.removeHeader(name);
  }
  for (const [name, value] of Object.entries(headers)) {
    res.setHeader(name, value!);
  }
}

/**
 * Run the rest of the request inside a transaction.
 *
 * The response is held back until the transaction has committed, so the
 * client never sees a success for data that is not saved yet. Responses with
 * status >= 400 roll back the transaction. If the commit fails, the client
 * gets an error instead of the original response. If only `onCommit()` hooks
 * fail, the data is saved, so the error is logged and the response is sent.
 *
 * The handler must end the response, also when the client goes away. The
 * transaction is first rolled back when the handler is done, so the handler
 * never runs queries on a connection that is back in the pool.
 */
export function withTransaction(wrapper: {
  transaction: (fn: () => Promise<void>) => Promise<void>;
}): RequestHandler {
  return async function withTransactionMiddleware(req, res, next) {
    const end = res.end;
    const headersBeforeHandler = snapshotHeaders(res);
    let isClosed = false;
    let held = null as HeldResponse | null;
    const onClose = () => {
      isClosed = true;
    };

    try {
      await wrapper.transaction(async () => {
        await new Promise<void>((resolve, reject) => {
          res.end = function holdEnd(...args: unknown[]) {
            if (held) {
              logger.warn(
                'Response ended more than once inside withTransaction; keeping the first response.',
              );
              return res;
            }

            res.off('close', onClose);
            held = {
              endArgs: args,
              statusCode: res.statusCode,
              headers: snapshotHeaders(res),
            };

            if (isClosed) {
              reject(
                new RequestRollback(
                  'Request closed before the response finished; rolling back transaction.',
                ),
              );
            } else if (res.statusCode >= 400) {
              reject(
                new RequestRollback(
                  `Request finished with status ${res.statusCode}; rolling back transaction.`,
                ),
              );
            } else {
              resolve();
            }
            return res;
          } as Response['end'];

          res.once('close', onClose);
          next();
        });
      });
    } catch (error) {
      res.off('close', onClose);
      res.end = end;

      // The transaction failed before a response was held, or the commit failed
      // after a success response was held (so the success must not be sent).
      // Only onCommit() hooks failing means the commit worked.
      if (
        !held ||
        (!isClosed &&
          held.statusCode < 400 &&
          !(error instanceof CommitHookError))
      ) {
        if (!res.headersSent) {
          replaceHeaders(res, headersBeforeHandler);
          next(error);
          return;
        }
        // Part of the response is already sent, cut it off
        logger.error(error as Error);
        res.destroy();
        return;
      }

      // The rollback failed, or onCommit() hooks failed after the commit
      if (!(error instanceof RequestRollback)) {
        logger.error(error as Error);
      }

      // The client went away, there is nobody to respond to
      if (isClosed) {
        return;
      }
    }

    res.end = end;
    const { endArgs, statusCode, headers } = held!;
    try {
      if (!res.headersSent) {
        res.statusCode = statusCode;
        replaceHeaders(res, headers);
      }
      (end as (...args: unknown[]) => Response).apply(res, endArgs);
    } catch (error) {
      logger.error(error as Error);
      res.destroy();
    }
  };
}
