import * as path from 'node:path';

import {
  assertCsrfConfig,
  before,
  closeRedis,
  connectRedis,
  createJobWorker,
  createRouter,
  errorHandler,
  generateCsrfToken,
  getLogger,
  impress,
  mount,
  notFound,
  rateLimit,
  staticMiddleware,
  withDeadline,
} from '@devmoods/express-extras';
import { type } from 'arktype';

import { auth } from './auth.js';
import * as appJobs from './jobs.js';
import { router as profileRouter } from './profile.js';
import { jobs, postgres, redis } from './setup.js';
import { sync } from './sync.js';
import { invitesRouter, router as tripsRouter } from './trips.js';

const logger = getLogger();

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

  const app = impress({
    async onStart() {
      // Fail at start, not on the first login or request, when a secret is
      // missing.
      auth.assertConfig();
      assertCsrfConfig();
      await connectRedis(redis, { timeoutMs: 10_000 });
      await worker.start();
    },
    async beforeShutdown() {
      await sync.close();
    },
    async onShutdown() {
      // The worker waits for its jobs, and for Postgres if that does not answer.
      // A job that is cut off runs again later, so an email can be sent twice.
      await withDeadline(() => worker.stop(), 10_000).catch((error: Error) =>
        logger.error(error),
      );
      await Promise.allSettled([
        closeRedis(redis, { timeoutMs: 5000 }),
        postgres.end(),
      ]);
    },
    async healthCheck() {
      await withDeadline(
        () => Promise.all([redis.ping(), postgres.query('SELECT 1')]),
        2000,
      );
    },
  });

  app.use(before({ csrf: true, auth }));

  const api = createRouter();
  // mount() and not app.use(), so the routes command finds the routes.
  mount(app, '/api/v1', api);

  // The page is the same for everybody (and stored on the device), so the
  // token can not be in it.
  api.get('/csrf', { response: type({ token: 'string' }) }, (req, res) => {
    try {
      return { token: generateCsrfToken(req, res) };
    } catch {
      // The cookie is not ours, e.g. because CSRF_SECRET is changed. The
      // client can not remove it, so make a new one.
      return { token: generateCsrfToken(req, res, { overwrite: true }) };
    }
  });

  api.use('/auth/passwordless/request-token', ...loginRateLimits);
  api.use('/auth', auth.createRouter());
  api.use('/profile', profileRouter.getRouter());
  api.use('/trips', tripsRouter.getRouter());
  api.use('/invites', invitesRouter.getRouter());
  api.use('/sync', auth.protect(), sync.router.getRouter());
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
  app.get('/{*splat}', (req, res, next) => {
    if (!req.accepts('html') || path.extname(req.path) !== '') {
      return next();
    }
    res.setHeader('Cache-Control', 'no-cache');
    // With root, not a full path: Express does not send a file with a
    // dot folder (like ~/.apps) in its full path.
    // The callback is called after a good send too, so only pass on errors.
    res.sendFile('index.html', { root: client }, (error) => {
      if (error) {
        next(error);
      }
    });
  });

  app.use(notFound());
  app.use(errorHandler());

  return app;
}
