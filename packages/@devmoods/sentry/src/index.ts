import * as diagnosticsChannel from 'node:diagnostics_channel';

import { config, define, t, type ConfigFromDefs } from '@devmoods/config';
import {
  type LoggerAdapter,
  type MetricAttributes,
  type MetricsAdapter,
} from '@devmoods/observability';
import * as Sentry from '@sentry/node';

import {
  scrubBreadcrumb,
  scrubEvent,
  scrubStaticSpan,
  scrubStreamedSpan,
  scrubTransaction,
} from './redact.js';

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

type Integration = Extract<
  NonNullable<Sentry.NodeOptions['integrations']>,
  unknown[]
>[number];

export interface SentryOptions extends Sentry.NodeOptions {}

export const HTTP_ROUTE_CHANNEL = 'devmoods:http:route';

interface RouteMatchMessage {
  method: string;
  route: string;
}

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

/**
 * Returns true if an HTTP error should be reported to Sentry: only in
 * production, and only for non-4xx errors.
 */
export function shouldHandleHttpError(error: unknown): boolean {
  const status = getHttpStatusCode(error);

  return (
    process.env.NODE_ENV === 'production' &&
    (status == null || status < 400 || status >= 500)
  );
}

/**
 * Sentry integration that listens for `devmoods:http:route` diagnostics
 * channel events and updates the active HTTP server span with low-cardinality
 * route names (`METHOD /route/pattern`).
 */
export function devmoodsHttpIntegration() {
  return {
    name: 'DevmoodsHttp',
    setupOnce() {
      const channel = diagnosticsChannel.channel(HTTP_ROUTE_CHANNEL);
      channel.subscribe((message) => {
        const { method, route } = message as RouteMatchMessage;
        const activeSpan = Sentry.getActiveSpan();
        if (!activeSpan) {
          return;
        }
        const rootSpan = Sentry.getRootSpan(activeSpan);
        rootSpan.updateName(`${method} ${route}`);
        rootSpan.setAttribute('http.route', route);
      });
    },
  };
}

/**
 * Incoming webhooks of Slack and Discord. The path has the secret: anyone with
 * the URL can post to the channel.
 */
function isWebhookUrl(url: string): boolean {
  const { hostname, pathname } = new URL(url);

  return (
    /^hooks\.slack(-gov)?\.com$/.test(hostname) ||
    (/^(.+\.)?discord(app)?\.com$/.test(hostname) &&
      /^\/api\/(v\d+\/)?webhooks\//.test(pathname))
  );
}

type StaticSpanCallback = Parameters<typeof Sentry.withStaticSpan>[0];

function isStaticSpanCallback(
  callback: unknown,
): callback is StaticSpanCallback {
  return (
    typeof callback === 'function' &&
    '_static' in callback &&
    Boolean((callback as { _static?: unknown })._static)
  );
}

function withBeforeSendSpan(
  options: SentryOptions,
): SentryOptions['beforeSendSpan'] {
  const appCallback = options.beforeSendSpan;
  const lifecycle = options.traceLifecycle ?? 'stream';

  if (
    appCallback &&
    isStaticSpanCallback(appCallback) !== (lifecycle === 'static')
  ) {
    const fix =
      lifecycle === 'static'
        ? 'wrap it with Sentry.withStaticSpan()'
        : 'remove Sentry.withStaticSpan()';
    throw new TypeError(
      `beforeSendSpan does not match traceLifecycle "${lifecycle}": ${fix}`,
    );
  }

  if (lifecycle === 'static') {
    const staticCallback = appCallback as StaticSpanCallback | undefined;
    return Sentry.withStaticSpan((span) => {
      const scrubbed = scrubStaticSpan(span);
      return staticCallback ? staticCallback(scrubbed) : scrubbed;
    });
  }

  return (span) => {
    const scrubbed = scrubStreamedSpan(span);
    return appCallback ? appCallback(scrubbed) : scrubbed;
  };
}

export async function sentryOptions(
  options: SentryOptions = {},
): Promise<SentryOptions> {
  const builtIn = [
    ...(await getNativeIntegrations()),
    devmoodsHttpIntegration(),
    // Takes the place of the Sentry default with the same name. That one
    // records the full path of each `fetch`, in a span and a breadcrumb.
    Sentry.nativeNodeFetchIntegration({ ignoreOutgoingRequests: isWebhookUrl }),
  ];

  // Scrub tokens and OAuth query params before the app's own hooks run.
  // Only set `beforeSendTransaction` with `traceLifecycle: 'static'`, since
  // Sentry warns when it is set with the default `'stream'` lifecycle.
  const hooks: Pick<
    SentryOptions,
    | 'beforeSend'
    | 'beforeBreadcrumb'
    | 'beforeSendSpan'
    // oxlint-disable-next-line typescript/no-deprecated -- supported for traceLifecycle: 'static'
    | 'beforeSendTransaction'
  > = {
    beforeSend: (event, hint) => {
      const scrubbed = scrubEvent(event);
      return options.beforeSend ? options.beforeSend(scrubbed, hint) : scrubbed;
    },
    beforeBreadcrumb: (breadcrumb, hint) => {
      const scrubbed = scrubBreadcrumb(breadcrumb);
      return options.beforeBreadcrumb
        ? options.beforeBreadcrumb(scrubbed, hint)
        : scrubbed;
    },
    beforeSendSpan: withBeforeSendSpan(options),
  };

  if (options.traceLifecycle === 'static') {
    // oxlint-disable-next-line typescript/no-deprecated -- supported for traceLifecycle: 'static'
    const appBeforeSendTransaction = options.beforeSendTransaction;
    // oxlint-disable-next-line typescript/no-deprecated -- supported for traceLifecycle: 'static'
    hooks.beforeSendTransaction = (event, hint) => {
      const scrubbed = scrubTransaction(event);
      return appBeforeSendTransaction
        ? appBeforeSendTransaction(scrubbed, hint)
        : scrubbed;
    };
  }

  return {
    dsn: config.SENTRY_DSN,
    tracesSampleRate: config.SENTRY_TRACES_SAMPLE_RATE,
    profileSessionSampleRate: config.SENTRY_PROFILES_SAMPLE_RATE,
    ...options,
    ...hooks,
    integrations: withBuiltInIntegrations(builtIn, options.integrations),
    dataCollection: {
      // Sentry sends request and response bodies by default. They hold
      // passwords, tokens and personal data, so they stay on the server
      // unless the app asks for them.
      httpBodies: [],
      ...options.dataCollection,
    },
  };
}

/**
 * Adds our integrations to the app's `integrations`, the way Sentry adds its
 * defaults: before an array, so an app integration with the same name wins,
 * and together with the defaults given to a function, so the app can remove
 * them.
 */
function withBuiltInIntegrations(
  builtIn: Integration[],
  integrations: SentryOptions['integrations'],
): SentryOptions['integrations'] {
  if (typeof integrations === 'function') {
    return (defaults) => integrations([...defaults, ...builtIn]);
  }
  return [...builtIn, ...(integrations ?? [])];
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
