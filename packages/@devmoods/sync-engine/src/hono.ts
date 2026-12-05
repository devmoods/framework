import { createRouter } from '@devmoods/express-extras/hono';

import { type createSyncEngine } from './server.js';

type SyncEngine = Pick<ReturnType<typeof createSyncEngine>, 'routes'>;

/**
 * The routes of the sync engine as a Hono router from
 * `@devmoods/express-extras/hono`. Mount it like the Express one, e.g. at
 * `/api/v1/sync`.
 */
export function createHonoRouter({ routes }: SyncEngine) {
  const router = createRouter();

  router.get(
    '/:spaceId',
    { query: routes.pullQuery, response: routes.pullResponse },
    (req) => routes.pull(req),
  );

  router.post(
    '/:spaceId',
    { request: routes.pushBody, response: routes.pushResponse },
    (req) => routes.push(req),
  );

  const { stream } = routes;
  if (stream) {
    router.get('/:spaceId/events', {}, async (req, c) =>
      stream.sseResponse({
        channels: await routes.channels(req),
        signal: c.req.raw.signal,
      }),
    );
  }

  return router;
}
