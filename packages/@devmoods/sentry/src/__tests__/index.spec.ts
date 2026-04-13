import { overrideConfig } from '@devmoods/config';

import { sentryOptions } from '../index.js';

test('sentryOptions', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});

  const reset = overrideConfig({
    SENTRY_DSN: 'https://example.com/sentry',
    SENTRY_TRACES_SAMPLE_RATE: 0.3,
    SENTRY_PROFILES_SAMPLE_RATE: 0.3,
    SENTRY_EVENT_LOOP_THRESHOLD: 750,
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
