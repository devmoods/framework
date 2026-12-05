import { type IncomingHttpHeaders, type IncomingMessage } from 'node:http';

import { type Context, type MiddlewareHandler } from 'hono';
import { accepts } from 'hono/accepts';
import { getCookie, setCookie } from 'hono/cookie';
import proxyaddr from 'proxy-addr';

import { BadRequest } from '../errors.js';
import {
  type HttpCookieOptions,
  type HttpHandler,
  type HttpRequest,
  type HttpResponse,
} from '../http.js';
import { DEFAULT_TRUST_PROXY } from '../listen.js';

/** What `@hono/node-server` gives as `c.env`. */
export interface NodeBindings {
  incoming?: IncomingMessage;
}

export type TrustProxy = boolean | number | string;

type TrustFn = (address: string, index: number) => boolean;

/** Like Express' `compileTrust()`. */
export function compileTrust(value: TrustProxy): TrustFn {
  if (value === true) {
    return () => true;
  }
  if (typeof value === 'number') {
    return (_address, index) => index < value;
  }
  if (value === false) {
    return () => false;
  }
  return proxyaddr.compile(value.split(',').map((part) => part.trim()));
}

const TRUST_KEY = 'devmoods.trustProxy';
const defaultTrust = compileTrust(DEFAULT_TRUST_PROXY);

/** Set by `impress()`, for `ip`, `host` and `protocol`. */
export function setTrust(c: Context, trust: TrustFn) {
  c.set(TRUST_KEY as never, trust as never);
}

function getTrust(c: Context): TrustFn {
  return (c.get(TRUST_KEY as never) as TrustFn | undefined) ?? defaultTrust;
}

function getIncoming(c: Context) {
  return (c.env as NodeBindings | undefined)?.incoming;
}

function getHeaders(c: Context): IncomingHttpHeaders {
  const incoming = getIncoming(c);
  if (incoming) {
    return incoming.headers;
  }
  const headers: IncomingHttpHeaders = {};
  c.req.raw.headers.forEach((value, name) => {
    headers[name] = value;
  });
  return headers;
}

const mimeTypes: Record<string, string> = {
  html: 'text/html',
  json: 'application/json',
  text: 'text/plain',
};

/** `html` is `text/html`, like in Express' `req.accepts()`. */
const toMimeType = (type: string) =>
  type.includes('/') ? type : (mimeTypes[type] ?? `application/${type}`);

/** The first value of a header, like Express reads `X-Forwarded-*`. */
const firstValue = (value: string | string[] | undefined) =>
  String(value ?? '')
    .split(',')[0]!
    .trim() || undefined;

/**
 * The request as `HttpRequest`, so code for Express (auth, CSRF, rate
 * limits) can read it. `ip`, `host` and `protocol` follow `trust proxy` like
 * in Express. Without Node (`app.request()`), there is no `ip`.
 */
export function toHttpRequest(c: Context, body?: unknown): HttpRequest {
  // Made once per request: auth, CSRF, logs and the route all read it.
  let req = c.get(REQUEST_KEY as never) as HttpRequest | undefined;
  if (!req) {
    req = createHttpRequest(c);
    c.set(REQUEST_KEY as never, req as never);
  }
  return body === undefined ? req : { ...req, body };
}

const REQUEST_KEY = 'devmoods.httpRequest';

function createHttpRequest(c: Context): HttpRequest {
  const incoming = getIncoming(c);
  const headers = getHeaders(c);
  const trust = getTrust(c);
  const remoteAddress = incoming?.socket.remoteAddress;
  const trusted = remoteAddress != null && trust(remoteAddress, 0);

  const protocol =
    (trusted && firstValue(headers['x-forwarded-proto'])) ||
    (incoming
      ? (incoming.socket as { encrypted?: boolean }).encrypted
        ? 'https'
        : 'http'
      : new URL(c.req.url).protocol.slice(0, -1));
  const host =
    (trusted && firstValue(headers['x-forwarded-host'])) ||
    headers.host ||
    undefined;

  return {
    method: c.req.method,
    path: c.req.path,
    headers,
    cookies: getCookie(c),
    ip: incoming ? proxyaddr(incoming, trust) : undefined,
    host,
    protocol,
    get: (name) => c.req.header(name),
    accepts: (types) => {
      const wanted = types.map(toMimeType);
      const type = accepts(c, {
        header: 'Accept',
        supports: wanted,
        default: '',
      });
      const index = wanted.indexOf(type);
      if (index !== -1) {
        return types[index]!;
      }
      // Hono never matches */*, Express takes the first type.
      return /(?:^|,)\s*\*\/\*/.test(c.req.header('accept') ?? '')
        ? types[0]!
        : false;
    },
  };
}

const sameSites = {
  strict: 'Strict',
  lax: 'Lax',
  none: 'None',
} as const;

/**
 * Cookies, headers and redirects from code for Express, on the Hono context.
 * Read `redirectTo` after, and answer with `c.redirect()`.
 */
export function toHttpResponse(c: Context) {
  const res = {
    redirectTo: undefined as string | undefined,
    cookie(name: string, value: string, options: HttpCookieOptions = {}) {
      const { maxAge, sameSite, ...rest } = options;
      setCookie(c, name, value, {
        ...rest,
        // Seconds here, milliseconds in Express
        ...(maxAge != null && { maxAge: Math.floor(maxAge / 1000) }),
        ...(typeof sameSite === 'string' && { sameSite: sameSites[sameSite] }),
        ...(sameSite === true && { sameSite: 'Strict' }),
        path: options.path ?? '/',
      });
    },
    redirect(url: string) {
      res.redirectTo = url;
    },
    setHeader(name: string, value: string) {
      c.header(name, value);
    },
  };
  return res satisfies HttpResponse;
}

const bodyless = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * The parsed body, like Express' JSON and form parsers give it: `{}` when
 * there is none. Hono keeps the text, so it can be read again.
 */
export async function readBody(c: Context): Promise<unknown> {
  if (bodyless.has(c.req.method)) {
    return {};
  }
  const type = c.req.header('content-type') ?? '';
  if (type.startsWith('application/json')) {
    const text = await c.req.text();
    if (!text) {
      return {};
    }
    try {
      return JSON.parse(text);
    } catch (error) {
      throw BadRequest('Invalid JSON', { cause: error });
    }
  }
  if (
    type.startsWith('application/x-www-form-urlencoded') ||
    type.startsWith('multipart/form-data')
  ) {
    return { ...(await c.req.parseBody({ all: true })) };
  }
  return {};
}

/**
 * Run middleware written for `HttpRequest` and `HttpResponse` (auth, CSRF)
 * as Hono middleware. It may set cookies and headers, redirect, or fail.
 */
export function fromHttpHandler(handler: HttpHandler): MiddlewareHandler {
  return async (c, next) => {
    const req = toHttpRequest(c);
    const res = toHttpResponse(c);
    await new Promise<void>((resolve, reject) => {
      const done = (error?: unknown) => (error ? reject(error) : resolve());
      Promise.resolve(handler(req, res, done)).then(() => {
        // Ended with a redirect, and next() not called
        if (res.redirectTo) {
          resolve();
        }
      }, reject);
    });
    if (res.redirectTo) {
      return c.redirect(res.redirectTo);
    }
    await next();
  };
}
