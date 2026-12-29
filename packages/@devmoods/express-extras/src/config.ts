import { define, merge, t } from '@devmoods/config';
import { postgresConfig } from '@devmoods/postgres';

declare module '@devmoods/config' {
  interface Config extends ConfigFromDefs<typeof app> {}
}

const app = define({
  CI: t.boolean(false),
  PORT: t.number(0),
  PUBLIC_URL: t.string(),
  AUTH_TOKEN_EXPIRES: t.number(3600 * 24 * 30),
  AUTH_TEMP_TOKEN_EXPIRES: t.number(3600),
  AUTH_OTP_EXPIRES: t.number(5 * 60),
  AUTH_OTP_MAX_ATTEMPTS: t.number(5),
  AUTH_JWT_SECRET: t.string(),
  AUTH_COOKIE_SAME_SITE: t.enum(['strict', 'lax', 'none'], 'strict'),
  REDIS_URL: t.string(),
  REDIS_KEY_PREFIX: t.string(),
  SENTRY_DSN: t.string(),
  SENTRY_TRACES_SAMPLE_RATE: t.number(0.3),
  SENTRY_PROFILES_SAMPLE_RATE: t.number(0.3),
  SENTRY_EVENT_LOOP_THRESHOLD: t.number(750),
  LOG_LEVEL: t.string(),
  LOG_SQL: t.boolean(),
  NODE_ENV: t.string(),
  CSRF_SECRET: t.string(),
  READINESS_PERIOD_MS: t.number(0),
  GRACE_PERIOD_MS: t.number(20_000),
  SLACK_WEBHOOK_URL: t.string(),
  VITE_USE_DEV_SERVER: t.boolean(false),
  ANALYTICS_SCRIPT: t.string(),

  /**
   * Email configuration
   */
  EMAIL_HOST: t.string(),
  EMAIL_PORT: t.number(587),
  EMAIL_USER: t.string(),
  EMAIL_PASS: t.string(),
  EMAIL_SENDER_NAME: t.string(),
  EMAIL_SENDER_ADDRESS: t.string(),
  EMAIL_REQUIRE_TLS: {
    // Read NODE_ENV when the config is loaded, the .env file may set it.
    parse: (raw) => t.boolean(process.env.NODE_ENV === 'production').parse(raw),
  },
  // Save emails in this folder, and do not send them. Not used in production.
  EMAIL_DIR: t.string(),

  /**
   * Google configuration
   */
  GOOGLE_AUTH_CLIENT_ID: t.string(),
  GOOGLE_AUTH_CLIENT_SECRET: t.string(),
});

export const config = merge(app, postgresConfig);
