import { readEnv } from './utils.js';

function lazy<T>(fn: () => T): { value: T } {
  return { value: fn() };
}

const baseConfig = {
  CI: readEnv.boolean('CI', false),
  PORT: readEnv.number('PORT', 0),
  PUBLIC_URL: readEnv('PUBLIC_URL', ''),
  AUTH_TOKEN_EXPIRES_IN: readEnv.number('AUTH_TOKEN_EXPIRES', 3600 * 24 * 30), // 30 days
  AUTH_TEMP_TOKEN_EXPIRES_IN: readEnv.number('AUTH_TEMP_TOKEN_EXPIRES', 3600),
  AUTH_OTP_EXPIRES_IN: readEnv.number('AUTH_OTP_EXPIRES', 5 * 60),
  AUTH_SECRET: readEnv('AUTH_JWT_SECRET', ''),
  AUTH_COOKIE_SAME_SITE: readEnv('AUTH_COOKIE_SAME_SITE', 'strict'),
  REDIS_URL: readEnv('REDIS_URL', ''),
  REDIS_KEY_PREFIX: readEnv('REDIS_KEY_PREFIX', ''),
  POSTGRES_URL: readEnv('POSTGRES_URL', ''),
  SENTRY_DSN: readEnv('SENTRY_DSN', ''),
  LOG_LEVEL: readEnv('LOG_LEVEL', 'INFO'),
  LOG_SQL: readEnv.boolean('LOG_SQL', false),
  NODE_ENV: readEnv('NODE_ENV', 'development'),
  CSRF_SECRET: readEnv('CSRF_SECRET', ''),
  READINESS_PERIOD_MS: readEnv.number('READINESS_PERIOD_MS', 0),
  GRACE_PERIOD_MS: readEnv.number('GRACE_PERIOD_MS', 20000),
  SLACK_WEBHOOK_URL: readEnv('SLACK_WEBHOOK_URL', ''),
  VITE_USE_DEV_SERVER: readEnv.boolean('VITE_USE_DEV_SERVER', false),

  /**
   * Email configuration
   */
  EMAIL_HOST: readEnv('EMAIL_HOST', ''),
  EMAIL_PORT: readEnv('EMAIL_PORT', '587'),
  EMAIL_USER: readEnv('EMAIL_USER', ''),
  EMAIL_PASS: readEnv('EMAIL_PASS', ''),
  EMAIL_SENDER_NAME: readEnv('EMAIL_SENDER_NAME', ''),
  EMAIL_SENDER_ADDRESS: readEnv('EMAIL_SENDER_ADDRESS', ''),
};

export const config = lazy(() => baseConfig);

export function extendConfig<T extends Record<string, unknown>>(appConfig: T) {
  return lazy(
    () => Object.assign(baseConfig, appConfig) as typeof baseConfig & T,
  );
}
