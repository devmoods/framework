import { MemoryEventStreamBackend } from '@devmoods/express-extras';
import { impress } from '@devmoods/express-extras/hono';

import { createTestEngine, id, postgres } from './utils.js';

import { createHonoRouter } from '../hono.js';

afterAll(async () => {
  await postgres.end();
});

async function serve(engine: ReturnType<typeof createTestEngine>) {
  const app = impress();
  app.route('/sync', createHonoRouter(engine).getRouter());
  await new Promise<void>((resolve) => app.server.listen(0, resolve));
  return {
    url: `http://localhost:${app.port}/sync`,
    async close() {
      app.server.closeAllConnections();
      await app.stop();
    },
  };
}

const headers = { 'x-user': 'alice', 'content-type': 'application/json' };

test('pulls, pushes and streams on Hono', async () => {
  const engine = createTestEngine({ events: new MemoryEventStreamBackend() });
  const server = await serve(engine);
  const space = id();

  expect((await fetch(`${server.url}/${space}`)).status).toBe(401);

  const pushed = await fetch(`${server.url}/${space}`, {
    method: 'POST',
    headers,
    body: JSON.stringify([
      {
        operationId: id(),
        entity: 'projects',
        id: id(),
        op: 'insert',
        data: { name: 'Home' },
      },
    ]),
  });
  expect(await pushed.json()).toEqual({ revision: 1, rejected: [] });

  const pulled = await fetch(`${server.url}/${space}?since=0`, { headers });
  expect(await pulled.json()).toMatchObject({ cursor: 1, epoch: 0 });
  expect(
    (await fetch(`${server.url}/${space}?since=-1`, { headers })).status,
  ).toBe(400);

  expect((await fetch(`${server.url}/${space}/events`)).status).toBe(401);
  const response = await fetch(`${server.url}/${space}/events`, { headers });
  expect(response.headers.get('content-type')).toBe('text/event-stream');
  const reader = response
    .body!.pipeThrough(new TextDecoderStream())
    .getReader();
  expect((await reader.read()).value).toBe('retry: 10000\n');
  await engine.apply(
    space,
    [
      {
        operationId: id(),
        entity: 'projects',
        id: id(),
        op: 'insert',
        data: { name: 'Cabin' },
      },
    ],
    { userId: 'alice' },
  );
  expect((await reader.read()).value).toBe(
    'event: data\ndata: {"revision":2}\n\n',
  );

  await engine.close();
  expect((await reader.read()).value).toBe('event: close\ndata: shutdown\n\n');
  await server.close();
});

test('there is no event stream without events', async () => {
  const engine = createTestEngine();
  const server = await serve(engine);
  expect(
    (await fetch(`${server.url}/${id()}/events`, { headers })).status,
  ).toBe(404);
  await server.close();
});
