import { type } from 'arktype';
import express from 'express';
import request, { type Response } from 'supertest';

import { createEventStream } from '../channels.js';
import { createRedis } from '../redis.js';
import { delay } from '../utils.js';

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

  const agent = request(app);

  // Capture the response text to check for received data
  let responseText = '';
  const responsePromise = new Promise<{
    err: Error | null;
    res: Response;
    text: string;
  }>((resolve) => {
    const req = agent
      .get('/')
      .timeout(1500)
      .buffer(true) // Enable buffering to capture response data
      .parse((res, callback) => {
        let data = '';
        res.on('data', (chunk) => {
          data += chunk.toString();
          responseText = data;
        });
        res.on('end', () => {
          callback(null, data);
        });
      })
      .end((err, res) => {
        resolve({ err, res, text: responseText });
      });

    // Let it run for 1 second, then abort
    setTimeout(() => {
      req.abort();
    }, 1000);
  });

  // Publish an event after starting the connection
  await new Promise((resolve) => setTimeout(resolve, 100));
  await eventStream.publish('test', { type: 'A' });

  const response = await responsePromise;

  expect(response.text).toMatchInlineSnapshot(`
    "retry: 10000
    event: data
    data: {"type":"A"}

    "
  `);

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

  const agent = request(app);

  // Capture the response text to check for received data
  let responseText = '';
  const responsePromise = new Promise<{
    err: Error | null;
    res: Response;
    text: string;
  }>((resolve) => {
    const req = agent
      .get('/')
      .timeout(1500)
      .buffer(true) // Enable buffering to capture response data
      .parse((res, callback) => {
        let data = '';
        res.on('data', (chunk) => {
          data += chunk.toString();
          responseText = data;
        });
        res.on('end', () => {
          callback(null, data);
        });
      })
      .end((err, res) => {
        resolve({ err, res, text: responseText });
      });

    // Let it run for 1 second, then abort
    setTimeout(() => {
      req.abort();
    }, 1000);
  });

  vi.spyOn(console, 'error').mockImplementation(() => {});
  // Publish an event after starting the connection
  await delay(100);
  await eventStream.publish('test', { type: 'A' });
  await delay(100);
  await eventStream.close();

  const response = await responsePromise;

  expect(response.text).toMatchInlineSnapshot(`
    "retry: 10000
    id: 1
    event: data
    data: {"type":"A"}

    event: close
    data: shutdown

    "
  `);

  await redis.close();
  vi.restoreAllMocks();
});
