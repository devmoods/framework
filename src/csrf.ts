import { createHash, randomBytes } from 'node:crypto';

import { type RequestHandler, type Request, type Response } from 'express';

import { setContext, useContext } from './context.js';
import { Forbidden } from './errors.js';
import { readEnv } from './utils.js';

const ignoredMethods = new Set(['GET', 'HEAD', 'OPTIONS']);

const defaultCookieName = () => {
  return process.env.NODE_ENV === 'production' && !readEnv.boolean('CI', false)
    ? '__Host-devmoods.x-csrf-token'
    : 'devmoods.x-csrf-token';
};

export const getCsrfSecret = () => {
  const secret = readEnv('CSRF_SECRET', '');
  if (!secret) {
    throw new Error('CSRF_SECRET is not set');
  }
  return secret;
};

export interface CsrfMiddlewareOptions {
  excempt?: boolean;
  cookieName?: string;
  sessionIdentifier?: (req: Request) => string;
}

interface CsrfOptions {
  excempt: boolean;
  cookieName: string;
  sessionIdentifier: string;
}

export function csrf({
  excempt = false,
  sessionIdentifier,
  cookieName,
}: CsrfMiddlewareOptions = {}): RequestHandler {
  return (req, res, next) => {
    const existingOptions = useCsrfOptions();
    setCsrfOptions({
      cookieName:
        cookieName ?? existingOptions.cookieName ?? defaultCookieName(),
      sessionIdentifier: sessionIdentifier
        ? sessionIdentifier(req)
        : existingOptions.sessionIdentifier,
      excempt,
    });
    next();
  };
}

const CSRF_CONTEXT_KEY = '@csrfConfig';

export function setCsrfOptions(options: CsrfOptions) {
  setContext(CSRF_CONTEXT_KEY, options);
}

function useCsrfOptions(): CsrfOptions {
  return (
    useContext<CsrfOptions>(CSRF_CONTEXT_KEY) || {
      excempt: true,
      cookieName: defaultCookieName(),
      sessionIdentifier: '',
    }
  );
}

interface TokenOptions {
  overwrite?: boolean;
}

const generateTokenAndHash = (
  req: Request,
  { overwrite = false }: TokenOptions = {},
) => {
  const secret = getCsrfSecret();
  const { sessionIdentifier, cookieName } = useCsrfOptions();
  const csrfCookie = req.cookies[cookieName];
  if (typeof csrfCookie === 'string' && !overwrite) {
    const [csrfToken, csrfTokenHash] = csrfCookie.split('|');
    if (
      validateTokenHash({
        csrfToken,
        csrfTokenHash,
        secret,
        sessionIdentifier,
      })
    ) {
      return { csrfToken, csrfTokenHash };
    }

    throw Forbidden('Invalid CSRF token');
  }

  const csrfToken = randomBytes(64).toString('hex');
  const csrfTokenHash = createHash('sha256')
    .update(`${sessionIdentifier}${csrfToken}${secret}`)
    .digest('hex');

  return { csrfToken, csrfTokenHash };
};

export const generateCsrfToken = (
  req: Request<any, any, any, any>,
  res: Response,
  options: TokenOptions = {},
) => {
  const { csrfToken, csrfTokenHash } = generateTokenAndHash(req, options);
  const cookieContent = `${csrfToken}|${csrfTokenHash}`;
  const { cookieName } = useCsrfOptions();
  res.cookie(cookieName, cookieContent, {
    sameSite: 'lax',
    path: '/',
    secure: process.env.NODE_ENV === 'production',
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
  if (typeof csrfToken !== 'string' || typeof csrfTokenHash !== 'string') {
    return false;
  }

  const expectedHash = createHash('sha256')
    .update(`${sessionIdentifier}${csrfToken}${secret}`)
    .digest('hex');

  return csrfTokenHash === expectedHash;
};

const validateRequest = (req: Request) => {
  const { cookieName, sessionIdentifier } = useCsrfOptions();
  const csrfCookie = req.cookies[cookieName];
  if (typeof csrfCookie !== 'string') {
    throw Forbidden('Missing CSRF cookie');
  }

  const [csrfToken, csrfTokenHash] = csrfCookie.split('|');
  const csrfTokenFromRequest = req.headers['x-csrf-token'];
  const secret = getCsrfSecret();

  if (!csrfTokenFromRequest) {
    throw Forbidden('Missing CSRF token');
  }

  if (csrfToken !== csrfTokenFromRequest) {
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
    const { excempt } = useCsrfOptions();

    if (excempt) {
      return;
    }

    if (ignoredMethods.has(req.method)) {
      return;
    }

    validateRequest(req);
  };
}
