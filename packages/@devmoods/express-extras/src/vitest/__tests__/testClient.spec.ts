import { createServer } from 'node:http';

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

  server.close();

  await client.get('/').catch(() => {});
  await client.post('/').catch(() => {});
  await client.put('/').catch(() => {});
  await anotherClient.delete('/').catch(() => {});
});
