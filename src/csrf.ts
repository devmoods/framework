import { createHash, randomBytes } from 'node:crypto';

import { type RequestHandler, type Request, type Response } from 'express';

import { setContext, useContext } from './context.js';
import { Forbidden } from './errors.js';
import { readEnv } from './utils.js';

export interface CsrfMiddlewareOptions {
  excempt?: boolean;
}

export function csrf({
  excempt = false,
}: CsrfMiddlewareOptions = {}): RequestHandler {
  return (req, res, next) => {
    setCsrfProtectionEnabled(!excempt);
    next();
  };
}

const CSRF_IDENTIFIER_CONTEXT_KEY = '@csrfRequestIdentifier';

export function setCsrfIdentifier(identifier: string) {
  setContext(CSRF_IDENTIFIER_CONTEXT_KEY, identifier);
}

export function useCsrfIdentifier() {
  return useContext<string>(CSRF_IDENTIFIER_CONTEXT_KEY) ?? '';
}

const CSRF_REQUIRED = '@csrfProtectionEnabled';

export function setCsrfProtectionEnabled(enabled: boolean) {
  setContext(CSRF_REQUIRED, enabled);
}

export function useCsrfProtectionEnabled() {
  return useContext<boolean>(CSRF_REQUIRED);
}

const ignoredMethods = new Set(['GET', 'HEAD', 'OPTIONS']);
const cookieName = '__Host-devmoods.x-csrf-token';

interface TokenOptions {
  overwrite?: boolean;
}

const generateTokenAndHash = (
  req: Request,
  { overwrite = false }: TokenOptions = {},
) => {
  const secret = readEnv('CSRF_SECRET', '')!;
  const sessionIdentifier = useCsrfIdentifier();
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
  const csrfCookie = req.cookies[cookieName];
  if (typeof csrfCookie !== 'string') {
    throw Forbidden('Missing CSRF cookie');
  }

  const [csrfToken, csrfTokenHash] = csrfCookie.split('|');
  const csrfTokenFromRequest = req.headers['x-csrf-token'];
  const secret = readEnv('CSRF_SECRET', '')!;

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
      sessionIdentifier: useCsrfIdentifier(),
    })
  ) {
    throw Forbidden('Invalid CSRF token');
  }
};

export function doubleCsrfProtection(req: Request<any, any, any, any>) {
  return async () => {
    const isCsrfProtectionEnabled = useCsrfProtectionEnabled();

    if (!isCsrfProtectionEnabled) {
      return;
    }

    if (ignoredMethods.has(req.method)) {
      return;
    }

    validateRequest(req);
  };
}
