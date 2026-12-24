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
import { router as fateRouter } from './fate.js';
import * as appJobs from './jobs.js';
import { router as passkeysRouter } from './passkeysRouter.js';
import { jobs, postgres, redis } from './setup.js';

import { live } from '../fate/live.js';

/** Somebody could fill an inbox with codes, or try all of them. */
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
    getKey: (req) =>
      typeof req.body?.email === 'string'
        ? req.body.email.trim().toLowerCase()
        : // No email: the request fails anyway, but not in a shared bucket
          `ip:${req.ip}`,
  }),
];

/** Needs no login, and each call stores a challenge in Redis for 5 minutes. */
export const passkeyRateLimit: ReturnType<typeof rateLimit> = rateLimit(redis, {
  namespace: 'login-passkey',
  max: 60,
  windowSizeInSeconds: 600,
});

// The jobs send emails, so they run in the same process.
const worker = createJobWorker({
  backend: jobs.backend,
  jobs: Object.values(appJobs),
  queues: jobs.queues,
});

// They start in this order and stop in the reverse order.
export const app = impress({
  resources: [
    resources.postgres(postgres),
    resources.redis(redis, { connectTimeoutMs: 10_000, stopTimeoutMs: 5000 }),
    // Live views end before Postgres, which brings their events
    live.resource,
    resources.worker(worker, { stopTimeoutMs: 10_000 }),
  ],
  onStart() {
    auth.assertConfig();
    assertCsrfConfig();
  },
});

app.use(before({ csrf: true, auth }));

const api = createRouter();
app.use('/api/v1', api);

// The page is the same for everybody, so the token can not be in it.
// A cookie that is not ours (e.g. because CSRF_SECRET is changed) gets a
// new token: the client can not remove it.
api.get('/csrf', { response: type({ token: 'string' }) }, (req, res) => ({
  token: generateCsrfToken(req, res, { replaceInvalid: true }),
}));

api.use('/auth/passwordless/request-token', ...loginRateLimits);
api.use('/auth/passkey/login-options', passkeyRateLimit);
api.use('/auth', auth.createRouter());
api.use('/passkeys', passkeysRouter);
// All reads and writes of the app. Logged out, every read finds nothing.
api.use('/fate', fateRouter);
api.use(notFound());

// The built client. In development, Vite serves it.
const client = path.resolve('dist/client');
app.use(
  staticMiddleware(client, {
    index: false,
    setHeaders(res, file) {
      if (file.startsWith(path.join(client, 'assets'))) {
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      } else {
        res.setHeader('Cache-Control', 'no-cache');
      }
    },
  }),
);
app.get('/{*splat}', async (req, res, next) => {
  if (!req.accepts('html') || path.extname(req.path) !== '') {
    return next();
  }
  res.setHeader('Cache-Control', 'no-cache');
  await sendFile(req, res, 'index.html', { root: client });
});

app.use(notFound());
app.use(errorHandler());
