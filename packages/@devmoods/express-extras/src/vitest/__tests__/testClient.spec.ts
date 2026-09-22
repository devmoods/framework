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
  await anotherClient.delete('/');

  await client.close();

  await client.get('/').catch(() => {});
  await client.post('/').catch(() => {});
  await client.put('/').catch(() => {});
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
