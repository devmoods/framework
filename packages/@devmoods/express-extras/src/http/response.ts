import { STATUS_CODES, type ServerResponse } from 'node:http';

import { type CookieOptions, type Response } from './types.js';

const ENHANCED_RESPONSE = Symbol('devmoods.enhancedResponse');

const PRIORITY_VALUES = {
  low: 'Low',
  medium: 'Medium',
  high: 'High',
} as const;

const SAME_SITE_VALUES = {
  lax: 'Lax',
  strict: 'Strict',
  none: 'None',
} as const;

const COOKIE_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const INVALID_COOKIE_ATTR_RE = /[\r\n;]/;

export function serializeCookie(
  name: string,
  value: string,
  options: CookieOptions = {},
): string {
  if (!COOKIE_NAME_RE.test(name)) {
    throw new TypeError(`Invalid cookie name: ${name}`);
  }
  const encode = options.encode ?? encodeURIComponent;
  const encodedValue = encode(value);
  if (INVALID_COOKIE_ATTR_RE.test(encodedValue)) {
    throw new TypeError(`Invalid cookie value for ${name}`);
  }
  let str = `${name}=${encodedValue}`;

  let expires = options.expires;
  if (options.maxAge != null && !Number.isNaN(options.maxAge)) {
    const maxAgeSec = Math.floor(options.maxAge / 1000);
    str += `; Max-Age=${maxAgeSec}`;
    if (!expires) {
      expires = new Date(Date.now() + options.maxAge);
    }
  }

  if (options.domain) {
    if (INVALID_COOKIE_ATTR_RE.test(options.domain)) {
      throw new TypeError(`Invalid cookie domain: ${options.domain}`);
    }
    str += `; Domain=${options.domain}`;
  }

  const cookiePath = options.path ?? '/';
  if (cookiePath) {
    if (INVALID_COOKIE_ATTR_RE.test(cookiePath)) {
      throw new TypeError(`Invalid cookie path: ${cookiePath}`);
    }
    str += `; Path=${cookiePath}`;
  }

  if (expires) {
    str += `; Expires=${expires.toUTCString()}`;
  }

  if (options.httpOnly) {
    str += '; HttpOnly';
  }

  if (options.secure) {
    str += '; Secure';
  }

  if (options.partitioned) {
    str += '; Partitioned';
  }

  if (options.priority) {
    str += `; Priority=${PRIORITY_VALUES[options.priority]}`;
  }

  if (options.sameSite) {
    const sameSite =
      options.sameSite === true ? 'Strict' : SAME_SITE_VALUES[options.sameSite];
    str += `; SameSite=${sameSite}`;
  }

  return str;
}

// Like encodeurl 2.0.3, which Express uses. Encodes the characters that
// are not allowed in a URL, and a % that does not start a %XX escape. A
// valid %XX escape is kept, so an already encoded URL is sent as is. Unlike
// encodeurl, \ is encoded: browsers read it as /, so /\evil.com would go to
// another site.
const ENCODE_CHARS_REGEXP =
  /(?:[^\x21\x23-\x3B\x3D\x3F-\x5B\x5D-\x5F\x61-\x7A\x7C\x7E]+|%+(?![0-9A-Fa-f]{2})){1,1024}/g;

// A surrogate pair, or a lone surrogate. encodeURI() throws on a lone one.
const SURROGATE_REGEXP = /([\uD800-\uDBFF][\uDC00-\uDFFF])|[\uD800-\uDFFF]/g;

function encodeUrl(url: string): string {
  return url
    .replace(SURROGATE_REGEXP, (_, pair?: string) => pair ?? '\uFFFD')
    .replace(ENCODE_CHARS_REGEXP, (match) => encodeURI(match));
}

export function enhanceResponse(rawRes: ServerResponse): Response {
  const res = rawRes as Response & { [ENHANCED_RESPONSE]?: boolean };
  if (res[ENHANCED_RESPONSE]) {
    return res;
  }
  res[ENHANCED_RESPONSE] = true;

  // Keep own properties so middleware can replace a method on one response.
  res.status = methods.status;
  res.append = methods.append;
  res.cookie = methods.cookie;
  res.json = methods.json;
  res.send = methods.send;
  res.redirect = methods.redirect;
  return res;
}

const methods = {
  status(this: Response, code: number) {
    this.statusCode = code;
    return this;
  },

  append(this: Response, field: string, value: string | string[]) {
    const prev = this.getHeader(field);
    let nextValue: string | string[] | number = value;

    if (prev !== undefined) {
      if (Array.isArray(prev)) {
        nextValue = prev.concat(value);
      } else if (Array.isArray(value)) {
        nextValue = [String(prev)].concat(value);
      } else {
        nextValue = [String(prev), value];
      }
    }

    this.setHeader(field, nextValue);
    return this;
  },

  cookie(this: Response, name: string, value: string, options?: CookieOptions) {
    this.append('Set-Cookie', serializeCookie(name, value, options));
    return this;
  },

  json(this: Response, body: unknown) {
    // JSON.stringify() gives undefined for undefined, a function or a
    // symbol. Send an empty body then, like Express.
    const payload = JSON.stringify(body) ?? '';
    if (!this.getHeader('content-type')) {
      this.setHeader('Content-Type', 'application/json; charset=utf-8');
    }
    const buf = Buffer.from(payload, 'utf8');
    this.setHeader('Content-Length', buf.byteLength);
    if (this.req.method === 'HEAD') {
      this.end();
    } else {
      this.end(buf);
    }
    return this;
  },

  send(this: Response, body?: unknown) {
    if (body === undefined || body === null) {
      if (this.statusCode !== 204 && this.statusCode !== 304) {
        if (this.getHeader('content-length') === undefined) {
          this.setHeader('Content-Length', 0);
        }
      }
      this.end();
      return this;
    }

    if (Buffer.isBuffer(body)) {
      if (!this.getHeader('content-type')) {
        this.setHeader('Content-Type', 'application/octet-stream');
      }
      this.setHeader('Content-Length', body.byteLength);
      if (this.req.method === 'HEAD') {
        this.end();
      } else {
        this.end(body);
      }
      return this;
    }

    if (typeof body === 'string') {
      const contentType = this.getHeader('content-type');
      if (!contentType) {
        this.setHeader('Content-Type', 'text/html; charset=utf-8');
      } else if (
        typeof contentType === 'string' &&
        contentType.startsWith('text/') &&
        !contentType.toLowerCase().includes('charset=')
      ) {
        this.setHeader('Content-Type', `${contentType}; charset=utf-8`);
      }
      const buf = Buffer.from(body, 'utf8');
      this.setHeader('Content-Length', buf.byteLength);
      if (this.req.method === 'HEAD') {
        this.end();
      } else {
        this.end(buf);
      }
      return this;
    }

    return this.json(body);
  },

  redirect(this: Response, statusOrUrl: number | string, maybeUrl?: string) {
    const status = typeof statusOrUrl === 'number' ? statusOrUrl : 302;
    const url = typeof statusOrUrl === 'number' ? maybeUrl! : statusOrUrl;
    const encoded = encodeUrl(url);

    this.statusCode = status;
    this.setHeader('Location', encoded);

    /* v8 ignore next -- @preserve */
    const statusText = STATUS_CODES[status] ?? 'Redirect';
    const body = `${statusText}. Redirecting to ${encoded}`;
    this.setHeader('Content-Type', 'text/plain; charset=utf-8');
    this.setHeader('Content-Length', Buffer.byteLength(body));

    if (this.req.method === 'HEAD') {
      this.end();
    } else {
      this.end(body);
    }
  },
};
