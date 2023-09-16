import * as Sentry from '@sentry/node';
import { type Application } from 'express';

import { attachSentryClientToLoggers } from './logger.js';
import { readEnv } from './utils.js';

export type { Sentry };

export interface SentryOptions extends Sentry.NodeOptions {}

export type CreateSentry = ReturnType<typeof createSentry>;

/**
 * Create a pre-configured Sentry client
 */
export function createSentry(options: SentryOptions = {}) {
  const client = Sentry;
  return {
    client,
    init(
      app: Application | null,
      getOptions: (defaultOptions: Sentry.NodeOptions) => Sentry.NodeOptions = (
        defaultOptions,
      ) => defaultOptions,
    ) {
      attachSentryClientToLoggers(client);
      Sentry.init(getOptions(createSentryOptions(app, options)));
    },
  };
}

/**
 * Construct sensible Sentry default options for an Express-based app.
 */
export function createSentryOptions(
  app: Application | null,
  options: SentryOptions = {},
) {
  return {
    dsn: readEnv('SENTRY_DSN'),
    integrations: [
      new Sentry.Integrations.Http({ tracing: true }),
      app && new Sentry.Integrations.Express({ app }),
    ].filter(Boolean) as Sentry.NodeOptions['integrations'],
    tracesSampleRate: 1.0,
    ...options,
  };
}
