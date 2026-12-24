import * as path from 'node:path';

import {
  assertCsrfConfig,
  before,
  createJobWorker,
  createRouter,
  errorHandler,
  generateCsrfToken,
  impress,
  notFound,
  rateLimit,
  resources,
  sendFile,
  staticMiddleware,
} from '@devmoods/express-extras';
import { type } from 'arktype';

import { auth } from './auth.js';
import * as appJobs from './jobs.js';
import { router as profileRouter } from './profile.js';
import { router as sessionsRouter } from './sessions.js';
import { jobs, postgres, redis } from './setup.js';
import { sync } from './sync.js';
import { invitesRouter, router as tripsRouter } from './trips.js';

/**
 * Somebody could fill an inbox with codes, or try all of them.
 *
 * The one by email can be used up by somebody else, so the owner has to wait up
 * to 15 minutes for a code. Those who are logged in do not notice. It is that,
 * or no limit for who has many addresses.
 */
export const loginRateLimits: ReturnType<typeof rateLimit>[] = [
  rateLimit(redis, {
    namespace: 'login-ip',
    max: 30,
    windowSizeInSeconds: 3600,
  }),
  rateLimit(redis, {
    namespace: 'login-email',
    max: 5,
    windowSizeInSeconds: 900,
    getKey: (req) => String(req.body?.email).trim().toLowerCase(),
  }),
];

/**
 * The same limits, since this sends codes to an address too. And one for the
 * user, so who has a stolen session can not try all codes.
 */
export const changeEmailRateLimits: ReturnType<typeof rateLimit>[] = [
  ...loginRateLimits,
  rateLimit(redis, {
    namespace: 'change-email-user',
    max: 5,
    windowSizeInSeconds: 900,
    getKey: () => auth.useCurrentUser()!.id,
  }),
];

// The only job is to send some emails, so it runs in the same process.
const worker = createJobWorker({
  backend: jobs.backend,
  jobs: Object.values(appJobs),
  queues: jobs.queues,
});

// They start in this order and stop in the reverse order, so the worker
// stops before Redis and Postgres.
export const app = impress({
  resources: [
    resources.postgres(postgres),
    resources.redis(redis, { connectTimeoutMs: 10_000, stopTimeoutMs: 5000 }),
    // The worker waits for its jobs, and for Postgres if that does not
    // answer. A job that is cut off runs again later, so an email can be
    // sent twice.
    resources.worker(worker, { stopTimeoutMs: 10_000 }),
    { name: 'sync', beforeShutdown: () => sync.close() },
  ],
  onStart() {
    // Fail at start, not on the first login or request, when a secret is
    // missing.
    auth.assertConfig();
    assertCsrfConfig();
  },
});

app.use(before({ csrf: true, auth }));

const api = createRouter();
app.use('/api/v1', api);

// The page is the same for everybody (and stored on the device), so the
// token can not be in it.
// A cookie that is not ours (e.g. because CSRF_SECRET is changed) gets a
// new token: the client can not remove it.
api.get('/csrf', { response: type({ token: 'string' }) }, (req, res) => ({
  token: generateCsrfToken(req, res, { replaceInvalid: true }),
}));

api.use('/auth/passwordless/request-token', ...loginRateLimits);
api.use('/auth/change-email-request', auth.protect(), ...changeEmailRateLimits);
api.use('/auth', auth.createRouter());
api.use('/profile', profileRouter);
api.use('/sessions', sessionsRouter);
api.use('/trips', tripsRouter);
api.use('/invites', invitesRouter);
api.use('/sync', auth.protect(), sync.router);
api.use(notFound());

// The built client. In development, Vite serves it.
const client = path.resolve('dist/client');
app.use(
  staticMiddleware(client, {
    index: false,
    setHeaders(res, file) {
      if (file.startsWith(path.join(client, 'assets'))) {
        // The names change when the content does
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      } else {
        res.setHeader('Cache-Control', 'no-cache');
      }
    },
  }),
);
// Every other page (GET or HEAD) gets index.html. '/{*splat}' also
// matches '/'.
app.get('/{*splat}', async (req, res, next) => {
  if (!req.accepts('html') || path.extname(req.path) !== '') {
    return next();
  }
  res.setHeader('Cache-Control', 'no-cache');
  await sendFile(req, res, 'index.html', { root: client });
});

app.use(notFound());
app.use(errorHandler());
