import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

import { config } from '@devmoods/config';

import { hideTemporaryTokens } from './auth/temporaryToken.js';
import {
  requestContext,
  setRequestContext,
  useRequestContext,
} from './context.js';
import { Forbidden, makeError } from './errors.js';
import {
  type Request,
  type RequestHandler,
  type Response,
} from './http/types.js';
import { getLogger } from './logger.js';

const logger = getLogger('csrf');

const ignoredMethods = new Set(['GET', 'HEAD', 'OPTIONS']);

const defaultCookieName = () => {
  return config.NODE_ENV === 'production' && !config.CI
    ? '__Host-devmoods.x-csrf-token'
    : 'devmoods.x-csrf-token';
};

export const getCsrfSecret = () => {
  const secret = config.CSRF_SECRET;
  if (!secret) {
    throw new Error('CSRF_SECRET is not set');
  }
  return secret;
};

/**
 * Throw when `CSRF_SECRET` is missing. Call it in `onStart`, so a server
 * without it fails at start, not on the first page or unsafe request.
 */
export function assertCsrfConfig() {
  getCsrfSecret();
}

/**
 * - `double-submit` (default): a token in a cookie and in the `X-CSRF-Token`
 *   header. Needs `CSRF_SECRET`.
 * - `fetch-metadata`: check the `Sec-Fetch-Site` and `Origin` headers that
 *   the browser sends. No secret, cookie or token.
 */
export type CsrfStrategy = 'double-submit' | 'fetch-metadata';

const strategies: readonly CsrfStrategy[] = ['double-submit', 'fetch-metadata'];

export interface CsrfMiddlewareOptions {
  /**
   * How to check unsafe requests. Defaults to `double-submit`.
   */
  strategy?: CsrfStrategy;
  /**
   * Origins, like `https://app.example.com`, that may send unsafe requests
   * from another site. Only used by the `fetch-metadata` strategy.
   */
  trustedOrigins?: string[];
  /**
   * Requests that need no token, like webhooks from another server.
   */
  exempt?: (req: Request) => boolean;
  cookieName?: string;
  sessionIdentifier?: (req: Request) => string;
}

interface CsrfOptions {
  strategy: CsrfStrategy;
  trustedOrigins: string[];
  exempt: boolean;
  cookieName: string;
  sessionIdentifier: string;
}

const parseTrustedOrigin = (origin: unknown) => {
  const url = typeof origin === 'string' ? URL.parse(origin) : null;
  if (!url || url.origin === 'null' || url.href !== `${url.origin}/`) {
    throw new TypeError(
      `csrf: trusted origin ${JSON.stringify(origin)} must be scheme://host[:port], like https://app.example.com`,
    );
  }
  return url.origin;
};

function createOptionsResolver({
  strategy,
  trustedOrigins,
  exempt,
  sessionIdentifier,
  cookieName,
}: CsrfMiddlewareOptions) {
  if (typeof exempt === 'boolean') {
    throw new TypeError(
      'csrf: `exempt` must be a function. Use before({ csrf: { exempt: (req) => ... } }) to exempt a route.',
    );
  }
  if (strategy !== undefined && !strategies.includes(strategy)) {
    throw new TypeError(
      `csrf: unknown strategy ${JSON.stringify(strategy)}. Use ${strategies.map((s) => `'${s}'`).join(' or ')}.`,
    );
  }
  if (trustedOrigins !== undefined && !Array.isArray(trustedOrigins)) {
    throw new TypeError('csrf: `trustedOrigins` must be a list of origins.');
  }
  const parsedTrustedOrigins = trustedOrigins?.map(parseTrustedOrigin);

  return (req: Request): CsrfOptions => {
    const existingOptions = useCsrfOptions();
    return {
      strategy: strategy ?? existingOptions.strategy,
      trustedOrigins: parsedTrustedOrigins ?? existingOptions.trustedOrigins,
      cookieName: cookieName ?? existingOptions.cookieName,
      sessionIdentifier: sessionIdentifier
        ? sessionIdentifier(req)
        : existingOptions.sessionIdentifier,
      // Not just truthy, a promise must not exempt the request.
      exempt: exempt?.(req) === true,
    };
  };
}

/**
 * Check the CSRF token of all unsafe requests that pass through.
 *
 * Usually set up with `before({ csrf: true })`.
 */
export function csrf(options: CsrfMiddlewareOptions = {}): RequestHandler {
  const resolveOptions = createOptionsResolver(options);
  return (req, res, next) => {
    const run = () => {
      const resolvedOptions = resolveOptions(req);
      setCsrfOptions(resolvedOptions);
      checkRequest(req, resolvedOptions);
      next();
    };
    if (requestContext.getStore()) {
      run();
    } else {
      requestContext.run(new Map(), run);
    }
  };
}

/**
 * The first half of `csrf()`: set the options, but do not check the token.
 *
 * @internal
 */
export function configureCsrf(options: CsrfMiddlewareOptions): RequestHandler {
  const resolveOptions = createOptionsResolver(options);
  return (req, res, next) => {
    setCsrfOptions(resolveOptions(req));
    next();
  };
}

/**
 * The second half of `csrf()`: check the token with the options that are set.
 *
 * @internal
 */
export function enforceCsrf(): RequestHandler {
  return (req, res, next) => {
    checkRequest(req, useCsrfOptions());
    next();
  };
}

const CSRF_CONTEXT_KEY = '@csrfConfig';

export function setCsrfOptions(
  options: Omit<CsrfOptions, 'strategy' | 'trustedOrigins'> &
    Partial<Pick<CsrfOptions, 'strategy' | 'trustedOrigins'>>,
) {
  setRequestContext(CSRF_CONTEXT_KEY, {
    strategy: 'double-submit',
    trustedOrigins: [],
    ...options,
  });
}

export function useCsrfOptions(): CsrfOptions {
  return (
    useRequestContext<CsrfOptions>(CSRF_CONTEXT_KEY) || {
      strategy: 'double-submit',
      trustedOrigins: [],
      exempt: true,
      cookieName: defaultCookieName(),
      sessionIdentifier: '',
    }
  );
}

interface TokenOptions {
  /**
   * Always make a new token, also when the cookie is valid.
   */
  overwrite?: boolean;

  /**
   * Make a new token when the cookie is invalid, instead of throwing
   * `Forbidden`. A valid cookie is kept.
   */
  replaceInvalid?: boolean;
}

/** A surrogate that is not half of a pair. */
const loneSurrogate = /\p{Surrogate}/u;

const computeTokenHash = ({
  csrfToken,
  secret,
  sessionIdentifier,
}: {
  csrfToken: string;
  secret: string;
  sessionIdentifier: string;
}) => {
  // The input is injective (see specs/smt), but the HMAC gets it as UTF-8,
  // where every lone surrogate is U+FFFD: two session identifiers would then
  // share their tokens. Headers and cookies have no lone surrogates.
  if (loneSurrogate.test(sessionIdentifier)) {
    throw new TypeError('csrf: sessionIdentifier has a lone surrogate');
  }
  return createHmac('sha256', secret)
    .update(`${sessionIdentifier.length}:${sessionIdentifier}|${csrfToken}`)
    .digest('hex');
};

const constantTimeEqual = (left: string, right: string) => {
  const leftBuffer = Buffer.from(left, 'utf8');
  const rightBuffer = Buffer.from(right, 'utf8');
  if (leftBuffer.length !== rightBuffer.length) {
    return false;
  }
  return timingSafeEqual(leftBuffer, rightBuffer);
};

const parseCsrfCookie = (cookie: string) => {
  const parts = cookie.split('|');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return null;
  }
  return { csrfToken: parts[0], csrfTokenHash: parts[1] };
};

const generateTokenAndHash = (
  req: Request,
  { overwrite = false, replaceInvalid = false }: TokenOptions = {},
) => {
  const secret = getCsrfSecret();
  // oxlint-disable-next-line eslint-plugin-react-hooks/rules-of-hooks
  const { sessionIdentifier, cookieName } = useCsrfOptions();
  const csrfCookie = req.cookies?.[cookieName];
  if (typeof csrfCookie === 'string' && !overwrite) {
    const parsed = parseCsrfCookie(csrfCookie);
    if (
      parsed &&
      validateTokenHash({
        csrfToken: parsed.csrfToken,
        csrfTokenHash: parsed.csrfTokenHash,
        secret,
        sessionIdentifier,
      })
    ) {
      return parsed;
    }

    if (!replaceInvalid) {
      throw Forbidden('Invalid CSRF token');
    }
  }

  const csrfToken = randomBytes(64).toString('hex');
  const csrfTokenHash = computeTokenHash({
    csrfToken,
    secret,
    sessionIdentifier,
  });

  return { csrfToken, csrfTokenHash };
};

/**
 * Give the token for the `X-CSRF-Token` header, and set its cookie.
 *
 * With the `fetch-metadata` strategy it gives `''` and sets no cookie, so
 * pages and `/csrf` endpoints keep working without `CSRF_SECRET`.
 */
export const generateCsrfToken = (
  req: Request<any, any, any, any>,
  res: Response,
  options: TokenOptions = {},
) => {
  // oxlint-disable-next-line eslint-plugin-react-hooks/rules-of-hooks
  if (useCsrfOptions().strategy === 'fetch-metadata') {
    return '';
  }
  const { csrfToken, csrfTokenHash } = generateTokenAndHash(req, options);
  const cookieContent = `${csrfToken}|${csrfTokenHash}`;
  // oxlint-disable-next-line eslint-plugin-react-hooks/rules-of-hooks
  const { cookieName } = useCsrfOptions();
  const secure =
    cookieName.startsWith('__Host-') ||
    cookieName.startsWith('__Secure-') ||
    process.env.NODE_ENV === 'production';
  res.cookie(cookieName, cookieContent, {
    sameSite: 'lax',
    path: '/',
    secure,
    httpOnly: true,
  });
  return csrfToken;
};

const validateTokenHash = ({
  csrfToken,
  csrfTokenHash,
  secret,
  sessionIdentifier,
}: {
  csrfToken: string;
  csrfTokenHash: string;
  secret: string;
  sessionIdentifier: string;
}) => {
  const expectedHash = computeTokenHash({
    csrfToken,
    secret,
    sessionIdentifier,
  });

  return constantTimeEqual(csrfTokenHash, expectedHash);
};

const getHeader = (req: Request<any, any, any, any>, name: string) => {
  const value = req.headers[name];
  return typeof value === 'string' && value ? value : undefined;
};

/**
 * The origins a request from the app itself has: the one of `PUBLIC_URL`, and
 * the one of the request (with `trust proxy`, from `X-Forwarded-*`).
 */
const getOwnOrigins = (req: Request<any, any, any, any>) => {
  const origins = new Set<string>();

  for (const url of [
    config.PUBLIC_URL,
    req.host && `${req.protocol}://${req.host}`,
  ]) {
    const origin = url ? URL.parse(url)?.origin : undefined;
    if (origin && origin !== 'null') {
      origins.add(origin);
    }
  }
  return origins;
};

/**
 * Like Go's `net/http.CrossOriginProtection`:
 *
 * 1. `Sec-Fetch-Site: same-origin` or `none`: allow.
 * 2. `Origin` in `trustedOrigins`: allow.
 * 3. Any other `Sec-Fetch-Site` (`same-site`, `cross-site`): reject.
 * 4. No `Sec-Fetch-Site` and no `Origin`: allow. It is not a browser, or a
 *    very old one, which `SameSite` cookies protect.
 * 5. No `Sec-Fetch-Site` (old browser, or not HTTPS): allow only when `Origin`
 *    is our own.
 */
const checkFetchMetadata = (
  req: Request<any, any, any, any>,
  trustedOrigins: string[],
) => {
  const secFetchSite = getHeader(req, 'sec-fetch-site');
  const origin = getHeader(req, 'origin');

  if (secFetchSite === 'same-origin' || secFetchSite === 'none') {
    return;
  }
  if (origin && trustedOrigins.includes(origin)) {
    return;
  }
  if (secFetchSite) {
    logger.warn('CSRF: cross-origin request rejected', {
      method: req.method,
      path: hideTemporaryTokens(req.path),
      secFetchSite,
      origin,
      trustedOrigins,
    });
    throw Forbidden('Cross-origin request');
  }
  if (!origin) {
    return;
  }

  const expected = getOwnOrigins(req);
  if (expected.has(origin)) {
    return;
  }
  // A wrong PUBLIC_URL or `trust proxy` ends here, so show what we expected.
  logger.warn('CSRF: Origin does not match', {
    method: req.method,
    path: hideTemporaryTokens(req.path),
    origin,
    expected: [...expected],
    trustedOrigins,
  });
  throw Forbidden('Cross-origin request');
};

/**
 * A 403 for a missing or bad double-submit token. The problem has
 * `code: 'csrf_token'`, so a client knows that a new token can help, and
 * does not send a change again that the app itself forbids.
 */
const tokenError = (detail: string) =>
  makeError(403, detail, { code: 'csrf_token' });

const checkRequest = (
  req: Request<any, any, any, any>,
  {
    strategy,
    trustedOrigins,
    exempt,
    cookieName,
    sessionIdentifier,
  }: CsrfOptions,
) => {
  if (exempt || ignoredMethods.has(req.method)) {
    return;
  }

  if (strategy === 'fetch-metadata') {
    checkFetchMetadata(req, trustedOrigins);
    return;
  }

  const csrfCookie = req.cookies?.[cookieName];
  if (typeof csrfCookie !== 'string') {
    throw tokenError('Missing CSRF cookie');
  }

  const parsed = parseCsrfCookie(csrfCookie);
  const csrfTokenFromRequest = req.headers['x-csrf-token'];
  const secret = getCsrfSecret();

  if (!parsed) {
    throw tokenError('Invalid CSRF token format');
  }

  const { csrfToken, csrfTokenHash } = parsed;

  if (typeof csrfTokenFromRequest !== 'string' || !csrfTokenFromRequest) {
    throw tokenError('Missing CSRF token');
  }

  if (!constantTimeEqual(csrfToken, csrfTokenFromRequest)) {
    throw tokenError('CSRF token mismatch');
  }

  if (
    !validateTokenHash({
      csrfToken: csrfTokenFromRequest,
      csrfTokenHash,
      secret,
      sessionIdentifier,
    })
  ) {
    throw tokenError('Invalid CSRF token');
  }
};

export function doubleCsrfProtection(req: Request<any, any, any, any>) {
  return async () => {
    // oxlint-disable-next-line eslint-plugin-react-hooks/rules-of-hooks
    checkRequest(req, useCsrfOptions());
  };
}
