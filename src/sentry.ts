import * as Sentry from '@sentry/node';
import * as Tracing from '@sentry/tracing';
import { Application } from 'express';

export function initSentry(
  app: Application,
  getOptions: (defaultOptions: Sentry.NodeOptions) => Sentry.NodeOptions = (
    defaultOptions
  ) => defaultOptions
) {
  const defaultOptions = {
    dsn: process.env.SENTRY_DSN,
    integrations: [
      new Sentry.Integrations.Http({ tracing: true }),
      new Tracing.Integrations.Express({ app }),
    ],
    tracesSampleRate: 1.0,
  };

  Sentry.init(getOptions(defaultOptions));
}
