import { sentryOptions } from '../sentry.js';

test('sentryOptions', async () => {
  expect(await sentryOptions()).toMatchInlineSnapshot(`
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
        {
          "afterAllSetup": [Function],
          "name": "ThreadBlocked",
          "start": [Function],
          "stop": [Function],
        },
      ],
      "profilesSampleRate": 0.3,
      "tracesSampleRate": 0.3,
    }
  `);
});
