import { sentryOptions } from '../sentry.js';

test('sentryOptions', () => {
  expect(sentryOptions()).toMatchInlineSnapshot(`
    {
      "dsn": "",
      "integrations": [
        {
          "_profiler": ContinuousProfiler {
            "_chunkData": undefined,
            "_client": undefined,
          },
          "name": "ProfilingIntegration",
          "setup": [Function],
        },
      ],
      "profilesSampleRate": 1,
      "tracesSampleRate": 1,
    }
  `);
});
