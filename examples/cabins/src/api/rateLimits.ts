import { rateLimit } from '@devmoods/express-extras';
import { type Request } from 'express';

import { redis } from './setup.js';

const getEmail = (req: Request) => String(req.body?.email).trim().toLowerCase();

/** All of these together, so one address can not try many accounts. */
export const authIpLimit: ReturnType<typeof rateLimit> = rateLimit(redis, {
  namespace: 'auth-ip',
  max: 100,
  windowSizeInSeconds: 900,
});

/** By address too, so nobody can lock others out of their account. */
export const loginLimit: ReturnType<typeof rateLimit> = rateLimit(redis, {
  namespace: 'login',
  max: 10,
  windowSizeInSeconds: 900,
  getKey: (req) => `${req.ip}:${getEmail(req)}`,
});

/**
 * For what sends an email, so nobody can fill the inbox of others.
 *
 * It is by email only, so somebody can use up the limit of another person, who
 * then has to wait up to 15 minutes to get an email from us. Who has a password
 * or Google can still log in. With the address in the key, one could send as
 * many emails as they have addresses.
 */
export const authEmailLimit: ReturnType<typeof rateLimit> = rateLimit(redis, {
  namespace: 'auth-email',
  max: 5,
  windowSizeInSeconds: 900,
  getKey: getEmail,
});
