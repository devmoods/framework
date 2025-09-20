import { postgresConfig } from '@devmoods/postgres';
import { define, merge, t, withDefault } from '@devmoods/typed-config';

declare module '@devmoods/typed-config' {
  interface Config extends ConfigFromDefs<typeof app> {}
}

const app = define({
  CI: withDefault(t.boolean(), false),
  PORT: withDefault(t.number(), 0),
  PUBLIC_URL: t.string(),
  AUTH_TOKEN_EXPIRES: withDefault(t.number(), 3600 * 24 * 30),
  AUTH_TEMP_TOKEN_EXPIRES: withDefault(t.number(), 3600),
  AUTH_OTP_EXPIRES: withDefault(t.number(), 5 * 60),
  AUTH_JWT_SECRET: t.string(),
  AUTH_COOKIE_SAME_SITE: withDefault(t.string(), 'strict'),
  REDIS_URL: t.string(),
  REDIS_KEY_PREFIX: t.string(),
  SENTRY_DSN: t.string(),
  LOG_LEVEL: t.string(),
  LOG_SQL: t.boolean(),
  NODE_ENV: t.string(),
  CSRF_SECRET: t.string(),
  READINESS_PERIOD_MS: withDefault(t.number(), 0),
  GRACE_PERIOD_MS: withDefault(t.number(), 20_000),
  SLACK_WEBHOOK_URL: t.string(),
  VITE_USE_DEV_SERVER: withDefault(t.boolean(), false),

  /**
   * Email configuration
   */
  EMAIL_HOST: t.string(),
  EMAIL_PORT: withDefault(t.number(), 587),
  EMAIL_USER: t.string(),
  EMAIL_PASS: t.string(),
  EMAIL_SENDER_NAME: t.string(),
  EMAIL_SENDER_ADDRESS: t.string(),
});

export const config = merge(app, postgresConfig);
