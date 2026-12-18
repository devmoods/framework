import { overrideConfig } from '@devmoods/config';

import { sentryOptions, type SentryOptions } from '../index.js';

type SentryIntegration = Extract<
  NonNullable<SentryOptions['integrations']>,
  unknown[]
>[number];

async function loadModuleWithSentryMock(initialized = true) {
  vi.resetModules();

  const rootSpan = {
    updateName: vi.fn(),
    setAttribute: vi.fn(),
  };
  let activeSpan: unknown = rootSpan;

  const sentryMock = {
    init: vi.fn(),
    close: vi.fn(),
    isInitialized: vi.fn(() => initialized),
    getActiveSpan: vi.fn(() => activeSpan),
    getRootSpan: vi.fn(() => rootSpan),
    captureException: vi.fn(),
    logger: {
      trace: vi.fn(),
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      fatal: vi.fn(),
    },
    metrics: {
      count: vi.fn(),
      gauge: vi.fn(),
      distribution: vi.fn(),
    },
  };

  vi.doMock('@sentry/node', () => sentryMock);

  await import('../setupTests.js');
  const module = await import('../index.js');

  return {
    ...module,
    Sentry: sentryMock,
    rootSpan,
    setActiveSpan: (span: unknown) => {
      activeSpan = span;
    },
  };
}

test('sentryOptions', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});

  const reset = overrideConfig({
    SENTRY_DSN: 'https://example.com/sentry',
    SENTRY_TRACES_SAMPLE_RATE: 0.3,
    SENTRY_PROFILES_SAMPLE_RATE: 0.3,
    SENTRY_EVENT_LOOP_THRESHOLD: 750,
  });

  const options = await sentryOptions();

  expect(options).toEqual(
    expect.objectContaining({
      dsn: 'https://example.com/sentry',
      integrations: expect.any(Array),
      profileSessionSampleRate: 0.3,
      tracesSampleRate: 0.3,
    }),
  );

  reset();
});

describe('sentryOptions integrations', () => {
  const names = (integrations: SentryOptions['integrations']) => {
    if (!Array.isArray(integrations)) {
      throw new Error('Expected an array of integrations');
    }
    return integrations.map((integration) => integration.name);
  };
  const app = (name: string) => ({ name, setupOnce() {} });

  async function builtInNames() {
    return names((await sentryOptions()).integrations);
  }

  test('without integrations it sets up ours', async () => {
    const builtIn = await builtInNames();

    expect(builtIn).toContain('DevmoodsHttp');
    expect(
      names((await sentryOptions({ integrations: undefined })).integrations),
    ).toEqual(builtIn);
  });

  test('an array of integrations is added after ours', async () => {
    const builtIn = await builtInNames();

    const options = await sentryOptions({ integrations: [app('App')] });

    expect(names(options.integrations)).toEqual([...builtIn, 'App']);
  });

  test('an integration in the array replaces ours with the same name', async () => {
    const own = app('DevmoodsHttp');

    const options = await sentryOptions({ integrations: [own] });

    // Sentry keeps the last integration with a name.
    const named = (options.integrations as SentryIntegration[]).filter(
      (integration) => integration.name === 'DevmoodsHttp',
    );
    expect(named.at(-1)).toBe(own);
  });

  test('a function gets the defaults and ours, and decides', async () => {
    const builtIn = await builtInNames();
    const integrations = vi.fn((all: SentryIntegration[]) => [
      ...all.filter((integration) => integration.name !== 'DevmoodsHttp'),
      app('App'),
    ]);

    const options = await sentryOptions({ integrations });

    if (typeof options.integrations !== 'function') {
      throw new Error('Expected a function');
    }
    const result = options.integrations([app('Http')]);
    expect(integrations).toHaveBeenCalledOnce();
    expect(names(integrations.mock.calls[0]![0])).toEqual(['Http', ...builtIn]);
    expect(names(result)).toEqual([
      'Http',
      ...builtIn.filter((name) => name !== 'DevmoodsHttp'),
      'App',
    ]);
  });
});

describe('HTTP integration', () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
  });

  test('ignores HTTP 40x errors in production', async () => {
    vi.stubEnv('NODE_ENV', 'production');

    const { shouldHandleHttpError } = await loadModuleWithSentryMock();

    expect(shouldHandleHttpError({ status: 400 })).toEqual(false);
    expect(shouldHandleHttpError({ statusCode: 401 })).toEqual(false);
    expect(shouldHandleHttpError({ status_code: '403' })).toEqual(false);
    expect(shouldHandleHttpError({ output: { statusCode: 429 } })).toEqual(
      false,
    );
  });

  test('handles server and unknown errors in production', async () => {
    vi.stubEnv('NODE_ENV', 'production');

    const { shouldHandleHttpError } = await loadModuleWithSentryMock();

    expect(shouldHandleHttpError(new Error('boom'))).toEqual(true);
    expect(shouldHandleHttpError({ status: 500 })).toEqual(true);
    expect(shouldHandleHttpError({ status: 399 })).toEqual(true);
    expect(shouldHandleHttpError({ status: 'invalid' })).toEqual(true);
    expect(shouldHandleHttpError(null)).toEqual(true);
  });

  test('does not handle errors outside production', async () => {
    vi.stubEnv('NODE_ENV', 'test');

    const { shouldHandleHttpError } = await loadModuleWithSentryMock();

    expect(shouldHandleHttpError({ status: 500 })).toEqual(false);
  });

  test('devmoodsHttpIntegration updates root span name and route attribute', async () => {
    const diagnosticsChannel = await import('node:diagnostics_channel');
    const {
      devmoodsHttpIntegration,
      HTTP_ROUTE_CHANNEL,
      rootSpan,
      setActiveSpan,
    } = await loadModuleWithSentryMock();

    const integration = devmoodsHttpIntegration();
    integration.setupOnce();

    const channel = diagnosticsChannel.channel(HTTP_ROUTE_CHANNEL);
    channel.publish({ method: 'GET', route: '/api/v1/cabins/:slug' });

    expect(rootSpan.updateName).toHaveBeenCalledWith(
      'GET /api/v1/cabins/:slug',
    );
    expect(rootSpan.setAttribute).toHaveBeenCalledWith(
      'http.route',
      '/api/v1/cabins/:slug',
    );

    // No-op when there is no active span
    setActiveSpan(undefined);
    rootSpan.updateName.mockClear();
    channel.publish({ method: 'POST', route: '/api/v1/bookings' });
    expect(rootSpan.updateName).not.toHaveBeenCalled();
  });
});

describe('SentryMetricsAdapter', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  test('increment calls Sentry.metrics.count with default value of 1', async () => {
    const { Sentry, SentryMetricsAdapter } = await loadModuleWithSentryMock();
    const adapter = new SentryMetricsAdapter();

    adapter.increment('req.count');

    expect(Sentry.metrics.count).toHaveBeenCalledWith('req.count', 1, {
      attributes: undefined,
    });
  });

  test('increment passes explicit value and attributes', async () => {
    const { Sentry, SentryMetricsAdapter } = await loadModuleWithSentryMock();
    const adapter = new SentryMetricsAdapter();

    adapter.increment('req.count', 5, { status: '200' });

    expect(Sentry.metrics.count).toHaveBeenCalledWith('req.count', 5, {
      attributes: { status: '200' },
    });
  });

  test('increment is a no-op when Sentry is not initialised', async () => {
    const { Sentry, SentryMetricsAdapter } =
      await loadModuleWithSentryMock(false);
    const adapter = new SentryMetricsAdapter();

    adapter.increment('req.count');

    expect(Sentry.metrics.count).not.toHaveBeenCalled();
  });

  test('gauge calls Sentry.metrics.gauge', async () => {
    const { Sentry, SentryMetricsAdapter } = await loadModuleWithSentryMock();
    const adapter = new SentryMetricsAdapter();

    adapter.gauge('mem.usage', 512, { host: 'web-1' });

    expect(Sentry.metrics.gauge).toHaveBeenCalledWith('mem.usage', 512, {
      attributes: { host: 'web-1' },
    });
  });

  test('gauge is a no-op when Sentry is not initialised', async () => {
    const { Sentry, SentryMetricsAdapter } =
      await loadModuleWithSentryMock(false);
    const adapter = new SentryMetricsAdapter();

    adapter.gauge('mem.usage', 512);

    expect(Sentry.metrics.gauge).not.toHaveBeenCalled();
  });

  test('distribution calls Sentry.metrics.distribution', async () => {
    const { Sentry, SentryMetricsAdapter } = await loadModuleWithSentryMock();
    const adapter = new SentryMetricsAdapter();

    adapter.distribution('payload.size', 2048, { route: '/upload' });

    expect(Sentry.metrics.distribution).toHaveBeenCalledWith(
      'payload.size',
      2048,
      {
        attributes: { route: '/upload' },
      },
    );
  });

  test('distribution is a no-op when Sentry is not initialised', async () => {
    const { Sentry, SentryMetricsAdapter } =
      await loadModuleWithSentryMock(false);
    const adapter = new SentryMetricsAdapter();

    adapter.distribution('payload.size', 2048);

    expect(Sentry.metrics.distribution).not.toHaveBeenCalled();
  });

  test('timing calls Sentry.metrics.distribution with unit millisecond', async () => {
    const { Sentry, SentryMetricsAdapter } = await loadModuleWithSentryMock();
    const adapter = new SentryMetricsAdapter();

    adapter.timing('db.query', 37, { table: 'users' });

    expect(Sentry.metrics.distribution).toHaveBeenCalledWith('db.query', 37, {
      unit: 'millisecond',
      attributes: { table: 'users' },
    });
  });

  test('timing is a no-op when Sentry is not initialised', async () => {
    const { Sentry, SentryMetricsAdapter } =
      await loadModuleWithSentryMock(false);
    const adapter = new SentryMetricsAdapter();

    adapter.timing('db.query', 37);

    expect(Sentry.metrics.distribution).not.toHaveBeenCalled();
  });
});
