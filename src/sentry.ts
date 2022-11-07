import * as Sentry from '@sentry/node';
import * as Tracing from '@sentry/tracing';
import { type Application } from 'express';

export type { Sentry };

export interface SentryOptions extends Sentry.NodeOptions {}

export type CreateSentry = ReturnType<typeof createSentry>;

/**
 * Create a pre-configured Sentry client
 */
export function createSentry(options: SentryOptions = {}) {
  return {
    client: Sentry,
    init(
      app: Application | null,
      getOptions: (defaultOptions: Sentry.NodeOptions) => Sentry.NodeOptions = (
        defaultOptions
      ) => defaultOptions
    ) {
      Sentry.init(getOptions(createSentryOptions(app, options)));
    },
  };
}

/**
 * Construct sensible Sentry default options for an Express-based app.
 */
export function createSentryOptions(
  app: Application | null,
  options: SentryOptions = {}
) {
  return {
    dsn: process.env.SENTRY_DSN,
    integrations: [
      new Sentry.Integrations.Http({ tracing: true }),
      app && new Tracing.Integrations.Express({ app }),
    ].filter(Boolean) as Sentry.NodeOptions['integrations'],
    tracesSampleRate: 1.0,
    ...options,
  };
}
