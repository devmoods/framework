import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

import { config } from '@devmoods/config';
import { type RequestHandler, type Request, type Response } from 'express';

import {
  requestContext,
  setRequestContext,
  useRequestContext,
} from './context.js';
import { Forbidden } from './errors.js';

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

export interface CsrfMiddlewareOptions {
  /**
   * Requests that need no token, like webhooks from another server.
   */
  exempt?: (req: Request) => boolean;
  cookieName?: string;
  sessionIdentifier?: (req: Request) => string;
}

interface CsrfOptions {
  exempt: boolean;
  cookieName: string;
  sessionIdentifier: string;
}

function createOptionsResolver({
  exempt,
  sessionIdentifier,
  cookieName,
}: CsrfMiddlewareOptions) {
  if (typeof exempt === 'boolean') {
    throw new TypeError(
      'csrf: `exempt` must be a function. Use before({ csrf: { exempt: (req) => ... } }) to exempt a route.',
    );
  }

  return (req: Request): CsrfOptions => {
    const existingOptions = useCsrfOptions();
    return {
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

export function setCsrfOptions(options: CsrfOptions) {
  setRequestContext(CSRF_CONTEXT_KEY, options);
}

export function useCsrfOptions(): CsrfOptions {
  return (
    useRequestContext<CsrfOptions>(CSRF_CONTEXT_KEY) || {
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

const computeTokenHash = ({
  csrfToken,
  secret,
  sessionIdentifier,
}: {
  csrfToken: string;
  secret: string;
  sessionIdentifier: string;
}) =>
  createHmac('sha256', secret)
    .update(`${sessionIdentifier.length}:${sessionIdentifier}|${csrfToken}`)
    .digest('hex');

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

export const generateCsrfToken = (
  req: Request<any, any, any, any>,
  res: Response,
  options: TokenOptions = {},
) => {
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

const checkRequest = (
  req: Request<any, any, any, any>,
  { exempt, cookieName, sessionIdentifier }: CsrfOptions,
) => {
  if (exempt || ignoredMethods.has(req.method)) {
    return;
  }

  const csrfCookie = req.cookies?.[cookieName];
  if (typeof csrfCookie !== 'string') {
    throw Forbidden('Missing CSRF cookie');
  }

  const parsed = parseCsrfCookie(csrfCookie);
  const csrfTokenFromRequest = req.headers['x-csrf-token'];
  const secret = getCsrfSecret();

  if (!parsed) {
    throw Forbidden('Invalid CSRF token format');
  }

  const { csrfToken, csrfTokenHash } = parsed;

  if (typeof csrfTokenFromRequest !== 'string' || !csrfTokenFromRequest) {
    throw Forbidden('Missing CSRF token');
  }

  if (!constantTimeEqual(csrfToken, csrfTokenFromRequest)) {
    throw Forbidden('CSRF token mismatch');
  }

  if (
    !validateTokenHash({
      csrfToken: csrfTokenFromRequest,
      csrfTokenHash,
      secret,
      sessionIdentifier,
    })
  ) {
    throw Forbidden('Invalid CSRF token');
  }
};

export function doubleCsrfProtection(req: Request<any, any, any, any>) {
  return async () => {
    // oxlint-disable-next-line eslint-plugin-react-hooks/rules-of-hooks
    checkRequest(req, useCsrfOptions());
  };
}
