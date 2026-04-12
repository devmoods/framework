import { overrideConfig } from '@devmoods/config';

import { sentryOptions } from '../sentry.js';

test('sentryOptions', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});

  const reset = overrideConfig({
    SENTRY_DSN: 'https://example.com/sentry',
  });

  const options = await sentryOptions();

  expect(options).toEqual(
    expect.objectContaining({
      dsn: 'https://example.com/sentry',
      enableLogs: true,
      integrations: expect.any(Array),
      profileSessionSampleRate: 0.3,
      tracesSampleRate: 0.3,
    }),
  );

  reset();
});
