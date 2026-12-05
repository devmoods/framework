import * as path from 'node:path';

import {
  assertCsrfConfig,
  createJobWorker,
  resources,
} from '@devmoods/express-extras';
import {
  before,
  createRouter,
  generateCsrfToken,
  impress,
  notFound,
  rateLimit,
  toHttpRequest,
} from '@devmoods/express-extras/hono';
import { createHonoRouter } from '@devmoods/sync-engine/hono';
import { serveStatic } from '@hono/node-server/serve-static';
import { type } from 'arktype';

import { auth } from './auth.js';
import * as appJobs from './jobs.js';
import { router as profileRouter } from './profile.js';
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

export async function createServer() {
  // The only job is to send some emails, so it runs in the same process.
  const worker = await createJobWorker({
    backend: jobs.backend,
    jobs: Object.values(appJobs),
    queues: jobs.queues,
  });

  // They start in this order and stop in the reverse order, so the worker
  // stops before Redis and Postgres.
  const app = impress({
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

  // The page is the same for everybody (and stored on the device), so the
  // token can not be in it.
  api.get('/csrf', { response: type({ token: 'string' }) }, (req, c) => {
    try {
      return { token: generateCsrfToken(c) };
    } catch {
      // The cookie is not ours, e.g. because CSRF_SECRET is changed. The
      // client can not remove it, so make a new one.
      return { token: generateCsrfToken(c, { overwrite: true }) };
    }
  });

  api.use('/auth/passwordless/request-token', ...loginRateLimits);
  api.use('/auth', auth.createRouter());
  api.use('/profile', profileRouter);
  api.use('/trips', tripsRouter);
  api.use('/invites', invitesRouter);
  api.use('/sync', auth.protect(), createHonoRouter(sync));
  api.use(notFound());

  // After its routes: Hono copies them when the router is added.
  app.route('/api/v1', api.getRouter());

  // The built client. In development, Vite serves it.
  const client = path.resolve('dist/client');
  const files = serveStatic({ root: client });
  app.use(async (c, next) => {
    const response = await files(c, next);
    if (response instanceof Response) {
      // Here, not in onFound: the response is made before it is called, so
      // c.header() there is lost.
      response.headers.set(
        'Cache-Control',
        // The names change when the content does
        c.req.path.startsWith('/assets/')
          ? 'public, max-age=31536000, immutable'
          : 'no-cache',
      );
      return response;
    }
  });
  // Every other page (GET or HEAD) gets index.html.
  const page = serveStatic({ root: client, path: 'index.html' });
  app.get('*', async (c, next) => {
    if (
      !toHttpRequest(c).accepts(['html']) ||
      path.extname(c.req.path) !== ''
    ) {
      return next();
    }
    c.header('Cache-Control', 'no-cache');
    return page(c, next);
  });

  return app;
}
