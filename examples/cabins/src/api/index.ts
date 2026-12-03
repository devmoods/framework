import { config } from '@devmoods/config';
import {
  assertCsrfConfig,
  before,
  closeRedis,
  connectRedis,
  createDocsRouter,
  errorHandler,
  notFound,
  route,
  generateCsrfToken,
  createRouter,
  impress,
  mount,
  sql,
  withDeadline,
} from '@devmoods/express-extras';
import { createSsrMiddleware } from '@devmoods/express-extras/vite/ssr';
import { admin } from '@devmoods/postgres-admin';
import { closeSentry } from '@devmoods/sentry';

import { auth } from './auth.js';
import { router as bookingsRouter } from './bookings.js';
import { getCabinBySlug, router as cabinsRouter } from './cabins.js';
import { pingJob, processStripeWebhookJob } from './jobs.js';
import { router as membershipRouter } from './membership.js';
import { authEmailLimit, authIpLimit, loginLimit } from './rateLimits.js';
import { eventStream, jobs, postgres, redis } from './setup.js';
import { createStripeWebhookRouter } from './stripe.js';
import { router as usersRouter, filterUser } from './users.js';

/**
 * How often a health check may add a ping job to the queue.
 */
const PING_JOB_INTERVAL_MS = 30_000;

export async function createServer(enableVite: boolean = true) {
  const onStart = async () => {
    // Fail at start, not on the first login or page, when a secret is missing.
    auth.assertConfig();
    assertCsrfConfig();
    await connectRedis(redis, { timeoutMs: 10_000 });
  };

  const beforeShutdown = async () => {
    await eventStream.close();
  };

  const onShutdown = async () => {
    await Promise.allSettled([
      closeRedis(redis, { timeoutMs: 5000 }),
      postgres.end(),
      // The client that adds jobs, kept open for a moment after each one.
      jobs.backend.close?.(),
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
    await withDeadline(
      () =>
        Promise.all([redis.ping(), postgres.query('SELECT 1'), pingJobQueue()]),
      2000,
    );
  };

  const app = impress({
    onStart,
    beforeShutdown,
    onShutdown,
    afterShutdown,
    healthCheck,
  });

  mount(
    app,
    '/webhooks/stripe',
    before({ json: false }),
    createStripeWebhookRouter({
      async onEvent(event) {
        await processStripeWebhookJob.delay(event);
      },
    }),
  );

  app.use(before({ csrf: true, auth }));

  // Cabins are added and changed here.
  mount(
    app,
    '/superadmin',
    auth.protect((u) => u.isSuperuser),
    admin({
      postgres,
      basename: '/superadmin',
      uiOptions: {
        title: 'Varde admin',
      },
    }),
  );

  const api = createRouter();
  // mount() and not app.use(), so the routes command and the OpenAPI spec
  // find the routes.
  mount(app, '/api/v1', api);

  api.use('/auth/login', authIpLimit, loginLimit);
  for (const path of [
    '/auth/passwordless/request-token',
    '/auth/reset',
    '/auth/verify-email-request',
  ]) {
    api.use(path, authIpLimit, authEmailLimit);
  }
  api.use('/auth', auth.createRouter());
  api.use('/users', usersRouter.getRouter());
  api.use('/docs', createDocsRouter(app, { version: 1 }));
  api.use('/cabins', cabinsRouter.getRouter());
  api.use('/bookings', bookingsRouter.getRouter());
  api.use('/membership', membershipRouter.getRouter());

  api.get(
    '/updates/:slug',
    {},
    eventStream.sse({
      getIdFromMessage() {
        return crypto.randomUUID();
      },
      async channels(req) {
        const cabin = await getCabinBySlug(String(req.params.slug));
        return [`cabin:${cabin.slug}`];
      },
    }),
  );

  // Otherwise the page for unknown URLs would answer.
  api.use(notFound());

  app.get(
    '/csrf',
    route((req, res) => {
      return { token: generateCsrfToken(req, res) };
    }),
  );

  app.get(
    '/robots.txt',
    route(() => [
      200,
      `User-agent: *\nDisallow: /bookings\nDisallow: /auth\nSitemap: ${config.PUBLIC_URL}/sitemap.xml\n`,
      { 'Content-Type': 'text/plain' },
    ]),
  );

  app.get(
    '/sitemap.xml',
    route(async () => {
      const cabins = await postgres.all<{ slug: string }>(sql`
        SELECT slug FROM cabins WHERE is_published ORDER BY slug
      `);
      const urls = [
        '/',
        '/cabins',
        '/membership',
        ...cabins.map(({ slug }) => `/cabins/${encodeURIComponent(slug)}`),
      ].map((path) => `<url><loc>${config.PUBLIC_URL}${path}</loc></url>`);
      return [
        200,
        `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls.join('')}</urlset>`,
        { 'Content-Type': 'application/xml' },
      ];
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
