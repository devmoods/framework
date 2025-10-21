import { config } from '@devmoods/config';
import { type Response, type Request } from 'express';
import jwt from 'jsonwebtoken';
import { v4 } from 'uuid';

import { InvalidToken } from './errors.js';
import { type ValidationSchema } from '../validate.js';

const ACCESS_TOKEN_COOKIE_NAME = 'access_token';

export const tokenSchema: ValidationSchema = {
  type: 'string',
  minLength: 6,
  maxLength: 256,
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

function jwtSignAsync(
  payload: any,
  secret: string,
  options: jwt.SignOptions,
): Promise<string> {
  return new Promise((resolve, reject) => {
    jwt.sign(payload, secret, options, (err, token) => {
      /* c8 ignore next 3 */
      if (err) {
        reject(err);
      }
      resolve(token!);
    });
  });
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
  const token = await jwtSignAsync({ v: version, ...payload }, secret, {
    expiresIn,
  });
  return { token, tokenType: 'Bearer' as const, expiresIn };
}

function jwtVerifyAsync(
  token: string,
  secret: string,
): Promise<string | jwt.JwtPayload | undefined> {
  return new Promise((resolve, reject) => {
    jwt.verify(token, secret, (err, decoded) => {
      if (err) {
        reject(err);
      }
      resolve(decoded);
    });
  });
}

/**
 * Decode the given JWT token.
 */
export async function decodeAccessToken(
  token: string,
  secret = config.AUTH_JWT_SECRET,
) {
  try {
    const decoded = await jwtVerifyAsync(token.trim(), secret);
    /* c8 ignore next 3 */
    if (typeof decoded === 'string') {
      throw new Error('decoded value not an object');
    }
    return { ...decoded };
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
  if (!req.headers.authorization) {
    return null;
  }

  const [type, token] = req.headers.authorization
    .split(' ')
    .map((s) => s.trim());

  if (token && type !== 'Bearer') {
    throw new InvalidToken('Only Bearer type supported in jwt()');
  }

  // No token given, this is not necessarilly an error case
  if (!token) {
    if (type) {
      return type;
      /* c8 ignore next 3 */
    }
    return null;
  }

  return token;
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

  if (req.cookies && ACCESS_TOKEN_COOKIE_NAME in req.cookies) {
    return req.cookies[ACCESS_TOKEN_COOKIE_NAME];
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
    res.cookie(ACCESS_TOKEN_COOKIE_NAME, v4(), {
      expires: new Date(1970, 0, 1),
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
