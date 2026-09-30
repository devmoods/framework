import { config, define, t, type ConfigFromDefs } from '@devmoods/config';
import {
  type LoggerAdapter,
  type MetricAttributes,
  type MetricsAdapter,
} from '@devmoods/observability';
import * as Sentry from '@sentry/node';
import { type ErrorRequestHandler } from 'express';

declare module '@devmoods/config' {
  interface Config extends ConfigFromDefs<typeof sentryConfig> {}
}

export const sentryConfig = define({
  SENTRY_DSN: t.string(),
  SENTRY_TRACES_SAMPLE_RATE: t.number(0.3),
  SENTRY_PROFILES_SAMPLE_RATE: t.number(0.3),
  SENTRY_EVENT_LOOP_THRESHOLD: t.number(750),
});

export type { Sentry };

export interface SentryOptions extends Sentry.NodeOptions {}

/* c8 ignore start */
export async function initSentry(options: SentryOptions = {}) {
  Sentry.init(await sentryOptions(options));
}

export async function closeSentry() {
  await Sentry.close(5000);
}
/* c8 ignore end */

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
    integrations: [
      ...nativeIntegrations,
      Sentry.expressIntegration({
        shouldHandleError(error) {
          const status = getHttpStatusCode(error);

          return (
            process.env.NODE_ENV === 'production' &&
            (status == null || status < 400 || status >= 500)
          );
        },
      }),
    ],
    ...options,
  };
}

function getHttpStatusCode(error: unknown) {
  if (error == null || typeof error !== 'object') {
    return undefined;
  }

  const {
    status,
    statusCode,
    status_code: statusCodeSnake,
    output,
  } = error as {
    status?: number | string;
    statusCode?: number | string;
    status_code?: number | string;
    output?: { statusCode?: number | string };
  };
  const value = status ?? statusCode ?? statusCodeSnake ?? output?.statusCode;
  const parsed = typeof value === 'string' ? Number.parseInt(value, 10) : value;

  return typeof parsed === 'number' && Number.isFinite(parsed)
    ? parsed
    : undefined;
}

/** @deprecated Express errors are captured automatically by sentryOptions' integration. */
export function sentryErrorHandler(): ErrorRequestHandler {
  return Sentry.expressErrorHandler() as ErrorRequestHandler;
}

/**
 * MetricsAdapter backed by `Sentry.metrics` (available in @sentry/node >=10.25.0).
 * Requires `Sentry.init()` to have been called; calls are silently dropped when
 * Sentry is not initialised, matching the behaviour of SentryLoggerAdapter.
 *
 * Instrument mapping:
 *   increment    → Sentry.metrics.count        (monotonically increasing counter)
 *   gauge        → Sentry.metrics.gauge        (current absolute value)
 *   distribution → Sentry.metrics.distribution (arbitrary value distribution)
 *   timing       → Sentry.metrics.distribution (distribution with unit "millisecond")
 */
export class SentryMetricsAdapter implements MetricsAdapter {
  increment(name: string, value = 1, attributes?: MetricAttributes): void {
    /* v8 ignore next -- @preserve */
    if (!Sentry.isInitialized()) {
      return;
    }
    Sentry.metrics.count(name, value, { attributes });
  }

  gauge(name: string, value: number, attributes?: MetricAttributes): void {
    /* v8 ignore next -- @preserve */
    if (!Sentry.isInitialized()) {
      return;
    }
    Sentry.metrics.gauge(name, value, { attributes });
  }

  distribution(
    name: string,
    value: number,
    attributes?: MetricAttributes,
  ): void {
    /* v8 ignore next -- @preserve */
    if (!Sentry.isInitialized()) {
      return;
    }
    Sentry.metrics.distribution(name, value, { attributes });
  }

  timing(name: string, value: number, attributes?: MetricAttributes): void {
    /* v8 ignore next -- @preserve */
    if (!Sentry.isInitialized()) {
      return;
    }
    Sentry.metrics.distribution(name, value, {
      unit: 'millisecond',
      attributes,
    });
  }
}

export class SentryLoggerAdapter implements LoggerAdapter {
  constructor() {}

  captureError(error: Error | null, attributes?: Record<string, any>) {
    /* v8 ignore next -- @preserve */
    if (error == null) {
      return;
    }

    /* v8 ignore next -- @preserve */
    if (Sentry.isInitialized()) {
      Sentry.captureException(error, {
        tags: attributes,
      });
    }
  }

  write(log: Record<string, any>) {
    const { message, ...attributes } = log;

    /* v8 ignore next -- @preserve */
    if (Sentry.isInitialized()) {
      const fn = log.level as
        | 'trace'
        | 'debug'
        | 'info'
        | 'warn'
        | 'error'
        | 'fatal';

      Sentry.logger[fn](message, attributes);
    }

    return true;
  }
}
