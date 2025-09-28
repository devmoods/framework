import { config } from '@devmoods/config';
import type * as Sentry from '@sentry/node';
import { eventLoopBlockIntegration } from '@sentry/node-native';
import { nodeProfilingIntegration } from '@sentry/profiling-node';

export type { Sentry };

export interface SentryOptions extends Sentry.NodeOptions {}

export function sentryOptions(options: SentryOptions = {}): SentryOptions {
  return {
    dsn: config.SENTRY_DSN,
    tracesSampleRate: config.SENTRY_TRACES_SAMPLE_RATE,
    profilesSampleRate: config.SENTRY_PROFILES_SAMPLE_RATE,
    integrations: [
      nodeProfilingIntegration(),
      eventLoopBlockIntegration({
        threshold: config.SENTRY_EVENT_LOOP_THRESHOLD,
      }),
    ],
    enableLogs: true,
    ...options,
  };
}
