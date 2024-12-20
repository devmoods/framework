import { readEnv } from './utils.js';

function lazy<T>(fn: () => T): { value: T } {
  return { value: fn() };
  // return {
  //   get value() {
  //     const value = fn();
  //     Object.defineProperty(this, 'value', { value });
  //     return value;
  //   },
  // };
}

const baseConfig = () => ({
  CI: readEnv.boolean('CI', false),
  PORT: readEnv.number('PORT', 0),
  AUTH_TOKEN_EXPIRES_IN: readEnv.number('AUTH_TOKEN_EXPIRES', 3600 * 24 * 30), // 30 days
  AUTH_TEMP_TOKEN_EXPIRES_IN: readEnv.number('AUTH_TEMP_TOKEN_EXPIRES', 3600),
  AUTH_SECRET: readEnv('AUTH_JWT_SECRET', ''),
  REDIS_URL: readEnv('REDIS_URL', ''),
  POSTGRES_URL: readEnv('POSTGRES_URL', ''),
  SENTRY_DSN: readEnv('SENTRY_DSN', ''),
  LOG_LEVEL: readEnv('LOG_LEVEL', 'INFO'),
  LOG_SQL: readEnv.boolean('LOG_SQL', false),
  NODE_ENV: readEnv('NODE_ENV', 'development'),
  CSRF_SECRET: readEnv('CSRF_SECRET', ''),
  READINESS_PERIOD_MS: readEnv.number('READINESS_PERIOD_MS', 0),
  GRACE_PERIOD_MS: readEnv.number('GRACE_PERIOD_MS', 20000),
  SLACK_WEBHOOK_URL: readEnv('SLACK_WEBHOOK_URL', ''),
});

export const config = {
  ...lazy(baseConfig),
  extend: <T extends Record<string, unknown>>(appConfig: T) => {
    const base = config.value;
    return lazy(() => ({ ...base, ...appConfig }) as typeof base & T);
  },
};
