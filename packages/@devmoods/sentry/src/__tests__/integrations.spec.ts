import * as Sentry from '@sentry/node';

import { sentryOptions } from '../index.js';

// The real SDK, to see which integrations it sets up from our options.
async function init(integrations: Sentry.NodeOptions['integrations']) {
  Sentry.init(
    await sentryOptions({
      dsn: 'https://public@sentry.example.com/1',
      profileSessionSampleRate: 0,
      transport: (options) =>
        Sentry.createTransport(options, async () => ({ statusCode: 200 })),
      integrations,
    }),
  );
  const client = Sentry.getClient()!;
  return (name: string) => client.getIntegrationByName(name);
}

afterEach(() => Sentry.close());

test('an array keeps ours', async () => {
  const extra = { name: 'App', setupOnce() {} };

  const integration = await init([extra]);

  expect(integration('App')).toBe(extra);
  expect(integration('DevmoodsHttp')).toBeDefined();
  expect(integration('Http')).toBeDefined();
});

test('an integration in the array replaces ours with the same name', async () => {
  const own = { name: 'DevmoodsHttp', setupOnce() {} };

  const integration = await init([own]);

  expect(integration('DevmoodsHttp')).toBe(own);
});

test('a function can leave ours out', async () => {
  const integration = await init((integrations) =>
    integrations.filter(({ name }) => name !== 'DevmoodsHttp'),
  );

  expect(integration('DevmoodsHttp')).toBeUndefined();
  expect(integration('Http')).toBeDefined();
});

test('a function gets ours', async () => {
  const integration = await init((integrations) => integrations);

  expect(integration('DevmoodsHttp')).toBeDefined();
});
