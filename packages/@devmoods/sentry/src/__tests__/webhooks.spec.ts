import { randomUUID } from 'node:crypto';
import dns from 'node:dns';
import { once } from 'node:events';
import * as net from 'node:net';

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

let server: net.Server;

beforeEach(async () => {
  // Every host name is this computer, so nothing is sent to Slack or Discord.
  vi.spyOn(dns, 'lookup').mockImplementation(((
    _hostname: string,
    _options: dns.LookupOptions,
    callback: (error: null, addresses: dns.LookupAddress[]) => void,
  ) => callback(null, [{ address: '127.0.0.1', family: 4 }])) as any);

  // Not `node:http`: Sentry would trace the URL in the server too.
  server = net.createServer((socket) => {
    socket.once('data', () => {
      socket.end(
        'HTTP/1.1 500 Internal Server Error\r\nContent-Length: 0\r\nConnection: close\r\n\r\n',
      );
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  envelopes.length = 0;
});

afterEach(() => {
  server.close();
});

afterAll(() => Sentry.close());

/**
 * Calls the URL, with a random secret in the path, and reports an error.
 * Returns the secret and all that Sentry got.
 */
async function callAndReport(host: string, path: string) {
  const { port } = server.address() as net.AddressInfo;
  // Sentry sends the source lines around an error, so the secret can not be
  // written in this file.
  const secret = randomUUID();
  const url = `http://${host}:${port}${path.replace(':secret', secret)}`;

  await Sentry.startSpan({ name: 'app-work' }, async () => {
    const response = await fetch(url, { method: 'POST' });
    await response.text();
    Sentry.captureException(new Error(`app-error ${port}`));
  });
  await Sentry.flush(5000);

  const sent = envelopes.join('\n');

  // Both the trace and the error were sent, so a leak would be seen here.
  expect(sent).toContain('"name":"app-work"');
  expect(sent).toContain(`"value":"app-error ${port}"`);

  return { secret, sent };
}

test.each([
  ['hooks.slack.com', '/services/T0/B0/:secret'],
  ['hooks.slack.com', '/workflows/T0/A0/1/:secret'],
  ['hooks.slack-gov.com', '/services/T0/B0/:secret'],
  ['discord.com', '/api/webhooks/1/:secret/slack'],
  ['discord.com', '/api/v10/webhooks/1/:secret'],
  ['discordapp.com', '/api/webhooks/1/:secret'],
  ['canary.discord.com', '/api/webhooks/1/:secret'],
])('the webhook URL %s%s is not sent to Sentry', async (host, path) => {
  const { secret, sent } = await callAndReport(host, path);

  expect(sent).not.toContain(secret);
});

test.each([
  ['api.example.com', '/services/:secret'],
  ['hooks.slack.com.example.com', '/services/:secret'],
  ['notdiscord.com', '/api/webhooks/:secret'],
  ['discord.com', '/api/users/:secret'],
])('other requests, like %s%s, are still traced', async (host, path) => {
  const { secret, sent } = await callAndReport(host, path);

  expect(sent).toMatch(new RegExp(`"url\\.path":{"value":"[^"]*${secret}"`));
  expect(sent).toMatch(new RegExp(`"category":"http"[^}]*${secret}`));
});
