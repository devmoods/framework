import {
  before,
  createDocsRouter,
  errorHandler,
  notFound,
  route,
  generateCsrfToken,
  createRouter,
  withTimeout,
  impress,
} from '@devmoods/express-extras';
import { createSsrMiddleware } from '@devmoods/express-extras/vite/ssr';
import { admin } from '@devmoods/postgres-admin';
import { closeSentry } from '@devmoods/sentry';

import { auth } from './auth.js';
import { pingJob, processStripeWebhookJob } from './jobs.js';
import { router as reviewsRouter } from './reviews.js';
import { eventStream, postgres, redis } from './setup.js';
import { createStripeWebhookRouter } from './stripe.js';
import { router as subscriptionsRouter } from './subscriptions.js';
import { router as usersRouter, filterUser } from './users.js';

/**
 * How often a health check may add a ping job to the queue.
 */
const PING_JOB_INTERVAL_MS = 30_000;

export async function createServer(enableVite: boolean = true) {
  const onStart = async () => {
    await withTimeout(() => redis.connect(), 10000);
  };

  const beforeShutdown = async () => {
    await eventStream.close();
  };

  const onShutdown = async () => {
    await Promise.allSettled([
      withTimeout(() => redis.close(), 5000).catch(() => redis.destroy()),
      postgres.end(),
    ]);
  };

  const afterShutdown = async () => {
    await closeSentry();
  };

  let lastPing: { at: number; result: Promise<unknown> } | undefined;

  /**
   * Check that the job queue takes jobs.
   *
   * /health is public, so a ping job per request would let anyone fill the
   * job queue. Requests inside the interval share the result of the last
   * ping. A failed ping is tried again by the next request.
   */
  const pingJobQueue = () => {
    if (lastPing == null || Date.now() - lastPing.at >= PING_JOB_INTERVAL_MS) {
      const ping = { at: Date.now(), result: pingJob.delay() };
      ping.result.catch(() => {
        if (lastPing === ping) {
          lastPing = undefined;
        }
      });
      lastPing = ping;
    }
    return lastPing.result;
  };

  const healthCheck = async () => {
    await Promise.all([
      withTimeout(() => redis.ping(), 1000),
      postgres.query('SELECT 1'),
      pingJobQueue(),
    ]);
  };

  const app = impress({
    trustProxy: true,
    onStart,
    beforeShutdown,
    onShutdown,
    afterShutdown,
    healthCheck,
  });

  app.use(
    '/webhooks/stripe',
    before({ json: false }),
    createStripeWebhookRouter({
      async onEvent(event) {
        await processStripeWebhookJob.delay(event);
      },
    }),
  );

  app.use(before({ csrf: true, auth }));

  app.use(
    '/superadmin',
    auth.protect((u) => u.isSuperuser),
    admin({
      postgres,
      basename: '/superadmin',
      uiOptions: {
        title: 'Super admin',
      },
    }),
  );

  const api = createRouter();
  app.use('/api/v1', api.getRouter());

  api.use('/auth', auth.createRouter());
  api.use('/users', usersRouter.getRouter());
  // @ts-expect-error something is up
  api.use('/docs', createDocsRouter(app, { version: 1 }));
  api.use('/subscriptions', subscriptionsRouter.getRouter());
  api.use('/reviews', reviewsRouter.getRouter());

  api.get(
    '/updates',
    {},
    eventStream.sse({
      getIdFromMessage() {
        return crypto.randomUUID();
      },
      channels() {
        const user = auth.useCurrentUser();
        const publicChannels = ['reviews'];
        return user ? [...publicChannels, `user:${user.id}`] : publicChannels;
      },
    }),
  );

  app.get(
    '/csrf',
    route((req, res) => {
      return { token: generateCsrfToken(req, res) };
    }),
  );

  app.get(
    '/admin',
    auth.protect((u) => u.isSuperuser),
    route(() => {
      return { message: 'Secret' };
    }),
  );

  if (enableVite) {
    const ssr = await createSsrMiddleware({
      server: app.server,
      async getInitialData() {
        const user = auth.useCurrentUser();
        return {
          user: user ? filterUser(user) : undefined,
        };
      },
    });
    app.use(ssr);
  }
  app.use(notFound());
  app.use(errorHandler());

  return app;
}
