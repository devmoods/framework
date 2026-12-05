import { AsyncLocalStorage } from 'node:async_hooks';
import * as crypto from 'node:crypto';
import { type ServerResponse } from 'node:http';

import { config } from '@devmoods/config';
import { metrics, startTimer } from '@devmoods/observability';
import { CommitHookError } from '@devmoods/postgres';
import {
  type Context,
  type ErrorHandler,
  type MiddlewareHandler,
  type NotFoundHandler,
} from 'hono';
import { getCookie, setCookie } from 'hono/cookie';
import { routePath } from 'hono/route';
import { type ContentfulStatusCode } from 'hono/utils/http-status';

import {
  fromHttpHandler,
  type NodeBindings,
  readBody,
  toHttpRequest,
  toHttpResponse,
} from './request.js';

import {
  ANONYMOUS_SESSION_KEY,
  REQUEST_ID_CONTEXT_KEY,
  requestContext,
  setRequestContext,
} from '../context.js';
import {
  type AnyCsrfMiddlewareOptions,
  configureCsrf,
  enforceCsrf,
  generateCsrfToken as generateExpressCsrfToken,
} from '../csrf.js';
import {
  convertToAPIError,
  logError,
  makeError,
  mapToProblem,
  NotFound,
} from '../errors.js';
import { type HttpRequest } from '../http.js';
import { getLogger } from '../logger.js';
import {
  type BeforeMiddlewareCSPDirectives,
  CSP_NONCE_KEY,
  defaultCspDirectives,
  LOG_REQUEST_FILTERED_PATHS,
} from '../middleware.js';
import { createRateLimiter, type RateLimitOptions } from '../rate-limit.js';
import { type RedisClient } from '../redis.js';

const logger = getLogger('http');

export interface BeforeOptions {
  /**
   * Set an `aid` cookie with a random id on requests that have none, and put
   * the id in the request context (`useAnonymousSession()`). Default true.
   */
  anonymousCookie?: boolean;
  /** Log `http request` at `info`, not `debug`. Default true. */
  logRequestStart?: boolean;
  /** Security headers, like helmet's. Default true. */
  securityHeaders?: boolean;
  /**
   * Check unsafe requests, for everything after `before()`. Use `exempt`
   * for requests that need no token.
   */
  csrf?: boolean | AnyCsrfMiddlewareOptions<HttpRequest>;
  allowUnsafeInlineScripts?: boolean;
  cspDirectives?: (
    defaults: BeforeMiddlewareCSPDirectives,
  ) => BeforeMiddlewareCSPDirectives;
  /** Auth from `createAuth()` of this module, to know the user early. */
  auth?: { middleware(options?: false): MiddlewareHandler };
}

function getOutgoing(c: Context) {
  return (c.env as { outgoing?: ServerResponse } | undefined)?.outgoing;
}

/** The route that matched, like `/api/v1/trips/:tripId`, for metrics. */
function getRouteLabel(c: Context) {
  const path = routePath(c, -1);
  return !path || path.endsWith('*') ? 'unknown' : path;
}

/**
 * Log `http response` when the response is done: on `close` under Node, so
 * also when the client goes away first.
 */
function logResponse(): MiddlewareHandler {
  return async (c, next) => {
    if (LOG_REQUEST_FILTERED_PATHS.some((p) => c.req.path.startsWith(p))) {
      return next();
    }
    const timer = startTimer();
    const log = (status: number | undefined, finished: boolean) => {
      const duration = timer.getDuration();
      const route = getRouteLabel(c);
      logger.info('http response', {
        method: c.req.method,
        url: c.req.url.slice(c.req.url.indexOf('/', 8)),
        path: c.req.path,
        route,
        duration,
        status,
        ...(finished ? {} : { aborted: true }),
      });
      if (finished && status != null) {
        metrics.distribution('http_request_duration_seconds', duration, {
          method: c.req.method,
          route,
          status: status >= 400 ? 'error' : 'success',
        });
      }
    };

    const outgoing = getOutgoing(c);
    if (outgoing) {
      outgoing.once(
        'close',
        AsyncLocalStorage.bind(() =>
          log(
            outgoing.headersSent ? outgoing.statusCode : undefined,
            outgoing.writableFinished,
          ),
        ),
      );
      await next();
      return;
    }
    await next();
    log(c.res.status, true);
  };
}

function logRequest(level: 'info' | 'debug'): MiddlewareHandler {
  return async (c, next) => {
    const req = toHttpRequest(c);
    logger[level]('http request', {
      method: req.method,
      path: req.path,
      ip: req.ip,
      userAgent: req.headers['user-agent'] ?? 'unknown',
      accept: req.headers['accept'] ?? 'unknown',
      host: req.headers['host'] ?? 'unknown',
      referer: req.headers['referer'] ?? 'unknown',
      origin: req.headers['origin'] ?? 'unknown',
    });
    await next();
  };
}

function anonymousCookie(): MiddlewareHandler {
  return async (c, next) => {
    let sessionId = getCookie(c, 'aid');
    if (!sessionId) {
      sessionId = crypto.randomUUID();
      setCookie(c, 'aid', sessionId, {
        maxAge: 365 * 24 * 60 * 60,
        httpOnly: true,
        secure: process.env.NODE_ENV === 'production',
        sameSite: config.AUTH_COOKIE_SAME_SITE as 'strict',
        path: '/',
      });
    }
    setRequestContext(ANONYMOUS_SESSION_KEY, sessionId);
    await next();
  };
}

// The headers helmet sets by default.
const SECURITY_HEADERS: Record<string, string> = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Origin-Agent-Cluster': '?1',
  'Referrer-Policy': 'no-referrer',
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
  'X-Content-Type-Options': 'nosniff',
  'X-DNS-Prefetch-Control': 'off',
  'X-Download-Options': 'noopen',
  'X-Frame-Options': 'SAMEORIGIN',
  'X-Permitted-Cross-Domain-Policies': 'none',
  'X-XSS-Protection': '0',
};

function securityHeaders(
  directives: BeforeMiddlewareCSPDirectives,
): MiddlewareHandler {
  return async (c, next) => {
    const incoming = (c.env as NodeBindings | undefined)?.incoming;
    const headers: Record<string, string> = {
      ...SECURITY_HEADERS,
      'Content-Security-Policy': Object.entries(directives)
        .map(([name, values]) =>
          [
            name,
            ...values.map((value) =>
              typeof value === 'function'
                ? value(incoming as never, getOutgoing(c) as never)
                : value,
            ),
          ].join(' '),
        )
        .join(';'),
    };
    // Before, so error responses get them too
    for (const [name, value] of Object.entries(headers)) {
      c.header(name, value);
    }
    await next();
    // A `Response` a handler made itself does not have them
    if (!c.res.headers.has('X-Content-Type-Options')) {
      for (const [name, value] of Object.entries(headers)) {
        c.res.headers.set(name, value);
      }
    }
  };
}

/** In development; in production, nginx sends it to the analytics service. */
function analyticsProxy(): MiddlewareHandler {
  return async (c, next) => {
    if (c.req.path === '/analytics.js') {
      return c.body('// no-op analytics proxy', 200, {
        'Content-Type': 'text/javascript',
      });
    }
    await next();
  };
}

/**
 * Middleware that must come before the routes: the request context, logs,
 * the anonymous cookie, CSRF, auth, the CSP nonce and security headers.
 *
 * There is no body parser: routes of `createRouter()` read the body.
 */
export function before({
  anonymousCookie: useAnonymousCookie = true,
  logRequestStart = true,
  securityHeaders: useSecurityHeaders = true,
  csrf: useCsrf = false,
  allowUnsafeInlineScripts = false,
  cspDirectives = (x) => x,
  auth,
}: BeforeOptions = {}): MiddlewareHandler {
  const chain = [
    logResponse(),
    useAnonymousCookie && anonymousCookie(),
    useCsrf && fromHttpHandler(configureCsrf(useCsrf === true ? {} : useCsrf)),
    auth?.middleware(false),
    logRequest(logRequestStart ? 'info' : 'debug'),
    useSecurityHeaders &&
      securityHeaders(
        cspDirectives(defaultCspDirectives(allowUnsafeInlineScripts)),
      ),
    useCsrf && fromHttpHandler(enforceCsrf()),
    analyticsProxy(),
  ].filter(Boolean) as MiddlewareHandler[];

  return async (c, next) => {
    const store = new Map<string, any>([
      [
        REQUEST_ID_CONTEXT_KEY,
        c.req.header('X-Request-ID') || crypto.randomUUID(),
      ],
      [CSP_NONCE_KEY, crypto.randomBytes(16).toString('base64')],
    ]);
    await requestContext.run(store, async () => {
      const dispatch = async (index: number): Promise<void> => {
        const middleware = chain[index];
        if (!middleware) {
          await next();
          return;
        }
        const response = await middleware(c, () => dispatch(index + 1));
        if (response instanceof Response) {
          c.res = response;
        }
      };
      await dispatch(0);
    });
  };
}

/**
 * A 404 problem, like `notFound()` on Express. For `app.notFound()`, or as
 * the last middleware of a router.
 */
export function notFound(): NotFoundHandler & MiddlewareHandler {
  return (c: Context): never => {
    throw NotFound(`Could not ${c.req.method} ${c.req.path}`);
  };
}

export interface ErrorHandlerOptions {
  /** For reports to another service. The default logs the error. */
  onError?: (error: Error) => void;
}

/** For `app.onError()`: errors as problem JSON, like on Express. */
export function errorHandler({
  onError = logError,
}: ErrorHandlerOptions = {}): ErrorHandler {
  return (error, c) => {
    onError(error);
    const problem = mapToProblem(convertToAPIError(error));
    return c.json(problem, problem.status as ContentfulStatusCode);
  };
}

/** Like `rateLimit()` on Express, as Hono middleware. */
export function rateLimit(
  redis: RedisClient,
  {
    getKey = (req) => req.ip || 'unknown',
    ...options
  }: Omit<RateLimitOptions, 'getKey'> & {
    /** Gets the request with its body. Default: the IP address. */
    getKey?: (req: HttpRequest) => string;
  },
) {
  const limiter = createRateLimiter(redis, options);
  const middleware: MiddlewareHandler = async (c, next) => {
    const req = toHttpRequest(c, await readBody(c));
    const { allowed, headers } = await limiter.consume(getKey(req));
    for (const [name, value] of Object.entries(headers)) {
      c.header(name, value);
    }
    if (!allowed) {
      throw makeError(429, 'Rate limit exceeded');
    }
    await next();
  };
  return Object.assign(middleware, {
    clear: limiter.clear,
    clearAll: limiter.clearAll,
  });
}

/**
 * Give the token for the `X-CSRF-Token` header, and set its cookie. Like
 * `generateCsrfToken(req, res)` on Express.
 */
export function generateCsrfToken(
  c: Context,
  options?: Parameters<typeof generateExpressCsrfToken>[2],
) {
  return generateExpressCsrfToken(toHttpRequest(c), toHttpResponse(c), options);
}

class RequestRollback extends Error {}

/**
 * Run the rest of the request in a transaction. A response with status 400
 * or more rolls it back, and the client gets the response only after the
 * commit. If the commit fails, the client gets the error instead.
 *
 * On Hono the handler returns its response, so it is simply kept until the
 * transaction is done.
 */
export function withTransaction(wrapper: {
  transaction: (fn: () => Promise<void>) => Promise<void>;
}): MiddlewareHandler {
  return async (c, next) => {
    try {
      await wrapper.transaction(async () => {
        await next();
        if (c.res.status >= 400) {
          throw new RequestRollback();
        }
      });
    } catch (error) {
      // The response is the one to send. onCommit() hooks that fail are
      // logged; the data is saved.
      if (error instanceof RequestRollback) {
        return;
      }
      if (error instanceof CommitHookError) {
        logger.error(error);
        return;
      }
      throw error;
    }
  };
}
