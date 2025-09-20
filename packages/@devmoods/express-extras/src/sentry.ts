import { config } from '@devmoods/typed-config';
import type * as Sentry from '@sentry/node';
import { eventLoopBlockIntegration } from '@sentry/node-native';
import { nodeProfilingIntegration } from '@sentry/profiling-node';

export type { Sentry };

export interface SentryOptions extends Sentry.NodeOptions {}

export function sentryOptions(options: SentryOptions = {}): SentryOptions {
  return {
    dsn: config.SENTRY_DSN,
    tracesSampleRate: 1.0,
    profilesSampleRate: 1.0,
    integrations: [
      nodeProfilingIntegration(),
      eventLoopBlockIntegration({ threshold: 300 }),
    ],
    enableLogs: true,
    ...options,
  };
}
