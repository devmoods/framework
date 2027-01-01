import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';

import { config } from '@devmoods/config';
import { type JWTPayload } from 'jose';

import { InvalidToken } from './errors.js';

import { type Request, type Response } from '../http/types.js';
import { type ValidationSchema } from '../validate.js';

const ACCESS_TOKEN_COOKIE_NAME = 'access_token';
const HS256_HEADER = Buffer.from(JSON.stringify({ alg: 'HS256' })).toString(
  'base64url',
);
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;

function parseJwtJson(segment: string): Record<string, unknown> {
  if (!BASE64URL_RE.test(segment)) {
    throw new Error('Invalid Compact JWS');
  }

  const parsed: unknown = JSON.parse(
    Buffer.from(segment, 'base64url').toString('utf8'),
  );

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('JWT must be a JSON object');
  }

  return parsed as Record<string, unknown>;
}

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

export function createTokenResponse(
  accessToken: AccessToken,
): [
  status: 201,
  body: { token: string },
  headers: { 'Cache-Control': string },
] {
  return [
    201,
    {
      token: accessToken.token,
    },
    {
      'Cache-Control': 'no-store',
    },
  ];
}

export type AccessToken = Awaited<ReturnType<typeof createAccessToken>>;

/**
 * Returns a signed JWT token.
 */
export async function createAccessToken(
  payload: any,
  version: string = '1',
  secret = config.AUTH_JWT_SECRET,
) {
  const expiresIn = config.AUTH_TOKEN_EXPIRES;
  const resolvedSecret = getJwtSecret(secret);
  const iat = Math.floor(Date.now() / 1000);
  const claims = {
    jti: randomUUID(),
    v: version,
    ...payload,
    exp: iat + expiresIn,
    iat,
  };
  const encodedPayload = Buffer.from(JSON.stringify(claims)).toString(
    'base64url',
  );
  const signingInput = `${HS256_HEADER}.${encodedPayload}`;
  const signature = createHmac('sha256', resolvedSecret)
    .update(signingInput)
    .digest('base64url');

  return {
    token: `${signingInput}.${signature}`,
    tokenType: 'Bearer' as const,
    expiresIn,
  };
}

/**
 * Decode the given JWT token.
 */
export async function decodeAccessToken(
  token: string,
  secret = config.AUTH_JWT_SECRET,
): Promise<JWTPayload> {
  const resolvedSecret = getJwtSecret(secret);
  try {
    const parts = token.trim().split('.');
    if (parts.length !== 3) {
      throw new Error('Invalid Compact JWS');
    }

    const [encodedHeader, encodedPayload, encodedSignature] = parts;
    const header = parseJwtJson(encodedHeader);
    if (header.alg !== 'HS256' || header.crit !== undefined) {
      throw new Error('unexpected "alg" value');
    }

    const expectedSignature = Buffer.from(
      createHmac('sha256', resolvedSecret)
        .update(`${encodedHeader}.${encodedPayload}`)
        .digest('base64url'),
    );
    const actualSignature = Buffer.from(encodedSignature);
    if (
      actualSignature.length !== expectedSignature.length ||
      !timingSafeEqual(actualSignature, expectedSignature)
    ) {
      throw new Error('signature verification failed');
    }

    const payload = parseJwtJson(encodedPayload) as JWTPayload;
    const now = Math.floor(Date.now() / 1000);

    if (payload.exp !== undefined) {
      if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp)) {
        throw new Error('unexpected "exp" claim value');
      }
      if (payload.exp <= now) {
        throw new Error('"exp" claim timestamp check failed');
      }
    }

    if (payload.nbf !== undefined) {
      if (typeof payload.nbf !== 'number' || !Number.isFinite(payload.nbf)) {
        throw new Error('unexpected "nbf" claim value');
      }
      if (payload.nbf > now) {
        throw new Error('"nbf" claim timestamp check failed');
      }
    }

    return payload;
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
  const sameSite = config.AUTH_COOKIE_SAME_SITE;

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
