import { sentryOptions } from '../sentry.js';

test('sentryOptions', () => {
  expect(sentryOptions()).toMatchInlineSnapshot(`
    {
      "dsn": "",
      "enableLogs": true,
      "integrations": [
        {
          "_profiler": ContinuousProfiler {
            "_chunkData": undefined,
            "_client": undefined,
            "_legacyProfilerMode": undefined,
            "_mode": undefined,
            "_profileLifecycle": undefined,
            "_sampled": undefined,
            "_sessionSamplingRate": undefined,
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
