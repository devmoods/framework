import { Request } from 'express';

/**
 * Extract a Bearer token from the HTTP Authorization header
 * of `req`.
 */
export function parseAuthorizationHeader(
  req: Request,
  requireBearerPrefix = true
): string | null {
  if (!req.headers.authorization) {
    return null;
  }

  const [type, token] = req.headers.authorization
    .split(' ')
    .map((s) => s.trim());

  if (token && type !== 'Bearer') {
    throw new Error('Only Bearer type supported in jwt()');
  }

  // No token given, this is not necessarilly an error case
  if (!token) {
    if (type) {
      return type;
    }
    return null;
  }

  return token;
}
