import { config } from '../config.js';

test('config', () => {
  expect(config.value).toBe(config.value);
  expect(config.value).toMatchInlineSnapshot(`
    {
      "AUTH_SECRET": "cTm3skOxKdbq7adp/kHM7Zge4GLipyGlmZ9MBQwHdl2Cb2a8SlV95JiXoouadK4WXNFvAmTkdfQkHxm1WHTsIw==",
      "CI": false,
      "CSRF_SECRET": "test",
      "GRACE_PERIOD_MS": 20000,
      "LOG_LEVEL": "FATAL",
      "LOG_SQL": false,
      "NODE_ENV": "test",
      "PORT": 0,
      "POSTGRES_URL": "postgresql://localhost:5432/express_extras_test",
      "READINESS_PERIOD_MS": 0,
      "REDIS_URL": "redis://localhost:6379",
      "SENTRY_DSN": "",
      "SLACK_WEBHOOK_URL": "",
      "TEMP_TOKEN_EXPIRES_IN": 3600,
      "TOKEN_EXPIRES_IN": 3600,
    }
  `);
});
