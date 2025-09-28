import { type } from 'arktype';
import express from 'express';

import { createEventStream } from '../channels.js';
import { createRedis } from '../redis.js';
import { delay } from '../utils.js';
import { createTestClient } from '../vitest/index.js';

test('createEventStream client close', async () => {
  const redis = createRedis();
  await redis.connect();

  const schema = type({
    type: "'A'",
  }).or(
    type({
      type: "'B'",
    }),
  );

  const eventStream = createEventStream(redis, schema);
  // @ts-expect-error C is not a valid event
  await eventStream.publish('test', { type: 'C' });

  const app = express();
  app.use('/', eventStream.sse({ channels: () => ['test'] }));

  const client = await createTestClient(app);

  // Use native fetch with AbortController
  const abortController = new AbortController();
  let responseText = '';

  const responsePromise = client
    .fetch('/', {
      signal: abortController.signal,
      json: false,
    })
    .then(async (response) => {
      if (!response.body) {
        return '';
      }

      const reader = response.body.getReader();
      let result = '';

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            break;
          }

          const chunk = new TextDecoder().decode(value);
          result += chunk;
          responseText = result;
        }
      } catch {
        // Expected when aborted
      }

      return result;
    })
    .catch(() => responseText);

  // Publish an event after starting the connection
  await new Promise((resolve) => setTimeout(resolve, 100));
  await eventStream.publish('test', { type: 'A' });

  // Let it run for 1 second, then abort
  setTimeout(() => {
    abortController.abort();
  }, 1000);

  const response = await responsePromise;

  // Debug: log the actual response
  console.log('Actual response:', JSON.stringify(response));
  console.log('Response length:', response.length);

  expect(response).toMatchInlineSnapshot(`
    "retry: 10000
    event: data
    data: {"type":"A"}

    "
  `);

  await client.close();
  await eventStream.close();
  await redis.close();
});

test('createEventStream server close', async () => {
  const redis = createRedis();
  await redis.connect();

  const schema = type({
    type: "'A'",
  }).or(
    type({
      type: "'B'",
    }),
  );

  const eventStream = createEventStream(redis, schema);
  // @ts-expect-error C is not a valid event
  await eventStream.publish('test', { type: 'C' });

  const app = express();
  app.use(
    '/',
    eventStream.sse({
      channels: () => ['test'],
      getIdFromMessage: () => '1',
    }),
  );

  // Create HTTP server directly
  const client = await createTestClient(app);

  // Use native fetch with AbortController
  const abortController = new AbortController();
  let responseText = '';

  const responsePromise = client
    .fetch('/', {
      signal: abortController.signal,
      json: false,
    })
    .then(async (response) => {
      if (!response.body) {
        return '';
      }

      const reader = response.body.getReader();
      let result = '';

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            break;
          }

          const chunk = new TextDecoder().decode(value);
          result += chunk;
          responseText = result;
        }
      } catch {
        // Expected when aborted
      }

      return result;
    })
    .catch(() => responseText);

  vi.spyOn(console, 'error').mockImplementation(() => {});
  // Publish an event after starting the connection
  await delay(100);
  await eventStream.publish('test', { type: 'A' });
  await delay(100);
  await eventStream.close();

  // Let it run for 1 second, then abort
  setTimeout(() => {
    abortController.abort();
  }, 1000);

  const response = await responsePromise;

  expect(response).toMatchInlineSnapshot(`
    "retry: 10000
    id: 1
    event: data
    data: {"type":"A"}

    event: close
    data: shutdown

    "
  `);

  await client.close();
  await redis.close();
  vi.restoreAllMocks();
});
