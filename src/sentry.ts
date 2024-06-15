import type * as Sentry from '@sentry/node';
import { nodeProfilingIntegration } from '@sentry/profiling-node';

import { readEnv } from './utils.js';

export type { Sentry };

export interface SentryOptions extends Sentry.NodeOptions {}

export function sentryOptions(options: SentryOptions = {}): SentryOptions {
  return {
    dsn: readEnv('SENTRY_DSN'),
    tracesSampleRate: 1.0,
    profilesSampleRate: 1.0,
    integrations: [nodeProfilingIntegration()],
    ...options,
  };
}
