import { createServer, type ServerResponse } from 'node:http';

import { createTestClient } from '../testClient.js';

test('createTestClient()', async () => {
  const server = createServer((req, res) => {
    res.writeHead(400);
    res.end('Hello');
  });

  await using client = await createTestClient(server);
  await using anotherClient = await client.duplicate();

  await client.get('/');
  await client.post('/');
  await client.put('/');
  await client.patch('/');
  await anotherClient.delete('/');

  await client.close();

  await client.get('/').catch(() => {});
  await client.post('/').catch(() => {});
  await client.put('/').catch(() => {});
  await client.patch('/').catch(() => {});
  await anotherClient.delete('/').catch(() => {});
});

test('close waits for in-flight requests to finish', async () => {
  let response: ServerResponse | undefined;
  let resolveRequestReceived!: () => void;
  const requestReceived = new Promise<void>((resolve) => {
    resolveRequestReceived = resolve;
  });
  const server = createServer((_req, res) => {
    response = res;
    resolveRequestReceived();
  });
  const client = await createTestClient(server);

  const request = client.get('/', { headers: { connection: 'close' } });
  await requestReceived;

  let closed = false;
  const closing = client.close().then(() => {
    closed = true;
  });
  await new Promise((resolve) => setImmediate(resolve));

  expect(closed).toBe(false);

  response?.end('Hello');
  await request;
  await closing;

  expect(closed).toBe(true);
  expect(server.listening).toBe(false);
});

test('close rejects server close errors', async () => {
  const server = createServer();
  const client = await createTestClient(server);
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });

  await expect(client.close()).rejects.toThrow('Server is not running');
});

test('preserves explicit Cookie headers and merges with cookieJar', async () => {
  const server = createServer((req, res) => {
    if (req.url === '/set') {
      res.setHeader('set-cookie', ['jar=1; Path=/', 'jar=2; Path=/']);
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ cookie: req.headers.cookie ?? null }));
  });

  await using client = await createTestClient(server);

  // Empty jar sends no Cookie header
  await expect(client.get('/')).resolves.toMatchResponse(200, { cookie: null });

  // Explicit Cookie header is preserved when jar is empty
  await expect(
    client.get('/', { headers: { Cookie: 'explicit=yes' } }),
  ).resolves.toMatchResponse(200, { cookie: 'explicit=yes' });

  // Multiple Set-Cookie headers apply in order, and explicit Cookie merges with jar
  await client.get('/set');

  await expect(client.get('/')).resolves.toMatchResponse(200, {
    cookie: 'jar=2',
  });
  await expect(
    client.get('/', { headers: { Cookie: 'extra=3' } }),
  ).resolves.toMatchResponse(200, { cookie: 'jar=2; extra=3' });
});

test('createTestClient rejects when server.listen emits an error', async () => {
  const listenError = new Error('listen failed');
  const server = createServer();
  vi.spyOn(server, 'listen').mockImplementation((() => {
    queueMicrotask(() => server.emit('error', listenError));
    return server;
  }) as any);

  await expect(createTestClient(server)).rejects.toBe(listenError);
});
