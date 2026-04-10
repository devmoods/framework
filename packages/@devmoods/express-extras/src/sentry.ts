import { config } from '@devmoods/config';
import type * as Sentry from '@sentry/node';

export type { Sentry };

export interface SentryOptions extends Sentry.NodeOptions {}

/**
 * Safely imports native Sentry integrations if available.
 * Returns null if native modules are not available (e.g., on unsupported Node.js versions).
 */
async function getNativeIntegrations() {
  const integrations = [];

  /* v8 ignore next -- @preserve */
  try {
    const { nodeProfilingIntegration } = await import('@sentry/profiling-node');
    integrations.push(nodeProfilingIntegration());
  } catch {
    // Native profiling integration not available
  }

  /* v8 ignore next -- @preserve */
  try {
    const { eventLoopBlockIntegration } = await import('@sentry/node-native');
    integrations.push(
      eventLoopBlockIntegration({
        threshold: config.SENTRY_EVENT_LOOP_THRESHOLD,
      }),
    );
  } catch {
    // Native event loop integration not available
  }

  return integrations;
}

export async function sentryOptions(
  options: SentryOptions = {},
): Promise<SentryOptions> {
  const nativeIntegrations = await getNativeIntegrations();

  return {
    dsn: config.SENTRY_DSN,
    tracesSampleRate: config.SENTRY_TRACES_SAMPLE_RATE,
    profileSessionSampleRate: config.SENTRY_PROFILES_SAMPLE_RATE,
    integrations: nativeIntegrations,
    enableLogs: true,
    ...options,
  };
}
