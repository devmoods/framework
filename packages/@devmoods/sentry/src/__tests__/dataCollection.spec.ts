import { once } from 'node:events';
import * as http from 'node:http';
import { type AddressInfo } from 'node:net';

import * as Sentry from '@sentry/node';

import { sentryOptions } from '../index.js';

const envelopes: string[] = [];

// The real SDK, tracing every request, with envelopes kept here instead
// of being sent.
Sentry.init(
  await sentryOptions({
    dsn: 'https://public@sentry.example.com/1',
    tracesSampleRate: 1,
    transport: (options) =>
      Sentry.createTransport(options, async (request) => {
        envelopes.push(
          typeof request.body === 'string'
            ? request.body
            : Buffer.from(request.body).toString('utf8'),
        );
        return { statusCode: 200 };
      }),
  }),
);

afterAll(() => Sentry.close());

test('request bodies are not sent to Sentry', async () => {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      res.end('{}');
    });
  });
  server.listen(0);
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;

  await fetch(`http://localhost:${port}/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'secret-password-in-body' }),
  });
  server.close();
  await Sentry.flush(5000);

  const sent = envelopes.join('\n');

  // The request was traced, so a leaked body would be seen here.
  expect(sent).toContain('auto.http.http_server');
  expect(sent).not.toContain('secret-password-in-body');
});

test('the app can still turn body collection on', async () => {
  const options = await sentryOptions({
    dataCollection: { httpBodies: ['incomingRequest'], userInfo: false },
  });

  expect(options.dataCollection).toEqual({
    httpBodies: ['incomingRequest'],
    userInfo: false,
  });
});
