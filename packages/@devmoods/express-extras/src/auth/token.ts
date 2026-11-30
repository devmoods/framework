import { randomUUID } from 'node:crypto';

import { config } from '@devmoods/config';
import { type Response, type Request } from 'express';
import { SignJWT, jwtVerify } from 'jose';

import { InvalidToken } from './errors.js';

import { type ValidationSchema } from '../validate.js';

const ACCESS_TOKEN_COOKIE_NAME = 'access_token';

export function getJwtSecret(secret = config.AUTH_JWT_SECRET) {
  if (!secret) {
    throw new Error('AUTH_JWT_SECRET is not set');
  }
  return secret;
}

export const tokenSchema: ValidationSchema = {
  type: 'string',
  minLength: 6,
  maxLength: 512,
};

export function createTokenResponse(accessToken: AccessToken) {
  return [
    201,
    {
      token: accessToken.token,
    },
    {
      'Cache-Control': 'no-store',
    },
  ] as const;
}

export type AccessToken = Awaited<ReturnType<typeof createAccessToken>>;

let cachedKey: { secret: string; key: Uint8Array } | undefined;

/** The HS256 key of `secret`. Built once, not for each token. */
function getSecretKey(secret: string) {
  if (cachedKey?.secret !== secret) {
    cachedKey = { secret, key: new TextEncoder().encode(secret) };
  }
  return cachedKey.key;
}

/**
 * Returns a signed JWT token.
 */
export async function createAccessToken(
  payload: any,
  version: string = '1',
  secret = config.AUTH_JWT_SECRET,
) {
  const expiresIn = config.AUTH_TOKEN_EXPIRES;
  const secretKey = getSecretKey(getJwtSecret(secret));

  const token = await new SignJWT({ jti: randomUUID(), v: version, ...payload })
    .setProtectedHeader({ alg: 'HS256' })
    .setExpirationTime(`${expiresIn}s`)
    .setIssuedAt(new Date())
    .sign(secretKey);

  return { token, tokenType: 'Bearer' as const, expiresIn };
}

/**
 * Decode the given JWT token.
 */
export async function decodeAccessToken(
  token: string,
  secret = config.AUTH_JWT_SECRET,
) {
  const resolvedSecret = getJwtSecret(secret);
  try {
    const secretKey = getSecretKey(resolvedSecret);
    const { payload } = await jwtVerify(token.trim(), secretKey, {
      algorithms: ['HS256'],
    });
    return { ...payload };
  } catch (error: any) {
    throw new InvalidToken(`Failed to decode auth token: ${error.message}`, {
      cause: error,
    });
  }
}

/**
 * Extract a Bearer token from the HTTP Authorization header
 * of `req`.
 */
export function parseAuthorizationHeader(req: Request): string | null {
  const header = req.headers.authorization?.trim();
  if (!header) {
    return null;
  }

  const parts = header.split(/\s+/);
  if (parts.length === 1) {
    if (parts[0].toLowerCase() === 'bearer') {
      return null;
    }
    return parts[0];
  }

  const [type, ...rest] = parts;
  if (type !== 'Bearer') {
    throw new InvalidToken('Only Bearer type supported in jwt()');
  }

  return rest.join(' ');
}

/**
 * Extract an access token from the `Request`-object.
 *
 * Checks multiple places and uses the first match. Priority:
 *   1. Request header `Authorization: `
 *   2. Cookie named `access_token`
 *
 */
export function extractAccessTokenFromRequest<T extends Request>(
  req: T,
): string | null {
  const authorizationHeader = parseAuthorizationHeader(req);

  if (authorizationHeader) {
    return authorizationHeader;
  }

  const cookie = req.cookies?.[ACCESS_TOKEN_COOKIE_NAME];
  if (typeof cookie === 'string' && cookie.length > 0) {
    return cookie;
  }

  return null;
}

/**
 * Set or expire the access token cookie.
 *
 * If the provided token is `null` the cookie will be cleared.
 */

export function setAccessTokenCookie(
  res: Response,
  token: string | null,
): void {
  const sameSite = config.AUTH_COOKIE_SAME_SITE as 'strict' | 'lax' | 'none';

  if (token == null) {
    res.cookie(ACCESS_TOKEN_COOKIE_NAME, '', {
      expires: new Date(0),
      httpOnly: true,
      sameSite,
      secure: process.env.NODE_ENV === 'production',
    });
  } else {
    res.cookie(ACCESS_TOKEN_COOKIE_NAME, token, {
      expires: new Date(Date.now() + config.AUTH_TOKEN_EXPIRES * 1000),
      httpOnly: true,
      sameSite,
      secure: process.env.NODE_ENV === 'production',
    });
  }
}
