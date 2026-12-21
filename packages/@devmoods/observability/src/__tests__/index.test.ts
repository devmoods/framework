import { Metrics, type MetricsAdapter, metrics, startTimer } from '../index.js';

test('startTimer', () => {
  vi.useFakeTimers();
  try {
    const timer = startTimer();
    vi.advanceTimersByTime(1);

    expect(timer.getDuration()).toBeGreaterThan(0);

    vi.advanceTimersByTime(500);

    expect(timer.getDuration()).toBeGreaterThanOrEqual(0.5);

    timer.reset();
    vi.advanceTimersByTime(1);

    expect(timer.getDuration()).toBeLessThan(0.01);
  } finally {
    vi.useRealTimers();
  }
});

test('Metrics: hasSubscribers returns false with no adapters', () => {
  const m = new Metrics();

  expect(m.hasSubscribers()).toBe(false);
});

test('Metrics: subscribe adds adapter and returns unsubscribe function', () => {
  const m = new Metrics();
  const adapter = {
    increment: vi.fn(),
    gauge: vi.fn(),
    distribution: vi.fn(),
    timing: vi.fn(),
  };

  const unsubscribe = m.subscribe(adapter);

  expect(m.hasSubscribers()).toBe(true);

  unsubscribe();

  expect(m.hasSubscribers()).toBe(false);
});

test('Metrics: routes increment to all adapters with default value', () => {
  const m = new Metrics();
  const a = {
    increment: vi.fn(),
    gauge: vi.fn(),
    distribution: vi.fn(),
    timing: vi.fn(),
  };
  const b = {
    increment: vi.fn(),
    gauge: vi.fn(),
    distribution: vi.fn(),
    timing: vi.fn(),
  };

  m.subscribe(a);
  m.subscribe(b);

  m.increment('req');

  expect(a.increment).toHaveBeenCalledWith('req', 1, undefined);
  expect(b.increment).toHaveBeenCalledWith('req', 1, undefined);

  m.increment('req', 5, { status: '200' });

  expect(a.increment).toHaveBeenCalledWith('req', 5, { status: '200' });
});

test('Metrics: routes gauge to all adapters', () => {
  const m = new Metrics();
  const adapter = {
    increment: vi.fn(),
    gauge: vi.fn(),
    distribution: vi.fn(),
    timing: vi.fn(),
  };
  m.subscribe(adapter);

  m.gauge('cpu', 0.75, { host: 'web-1' });

  expect(adapter.gauge).toHaveBeenCalledWith('cpu', 0.75, { host: 'web-1' });
});

test('Metrics: routes distribution to all adapters', () => {
  const m = new Metrics();
  const adapter = {
    increment: vi.fn(),
    gauge: vi.fn(),
    distribution: vi.fn(),
    timing: vi.fn(),
  };
  m.subscribe(adapter);

  m.distribution('payload.size', 1024);

  expect(adapter.distribution).toHaveBeenCalledWith(
    'payload.size',
    1024,
    undefined,
  );
});

test('Metrics: routes timing to all adapters', () => {
  const m = new Metrics();
  const adapter = {
    increment: vi.fn(),
    gauge: vi.fn(),
    distribution: vi.fn(),
    timing: vi.fn(),
  };
  m.subscribe(adapter);

  m.timing('db.query', 42, { table: 'users' });

  expect(adapter.timing).toHaveBeenCalledWith('db.query', 42, {
    table: 'users',
  });
});

test('Metrics: does not route to unsubscribed adapters', () => {
  const m = new Metrics();
  const adapter = {
    increment: vi.fn(),
    gauge: vi.fn(),
    distribution: vi.fn(),
    timing: vi.fn(),
  };

  const unsubscribe = m.subscribe(adapter);
  unsubscribe();

  m.increment('req');

  expect(adapter.increment).not.toHaveBeenCalled();
});

test('metrics is a shared Metrics instance', () => {
  expect(metrics).toBeInstanceOf(Metrics);
});

function createAdapter() {
  return {
    increment: vi.fn(),
    gauge: vi.fn(),
    distribution: vi.fn(),
    timing: vi.fn(),
  };
}

test('metrics: copies of the package share the adapters', async () => {
  vi.resetModules();
  // A second copy of the module, like a second install of the package
  const copy = (await import('../index.js?copy' as string)) as {
    metrics: Metrics;
  };

  expect(copy.metrics).not.toBe(metrics);

  const adapter = createAdapter();
  const unsubscribe = copy.metrics.subscribe(adapter);
  try {
    expect(metrics.hasSubscribers()).toBe(true);

    metrics.increment('req', 2, { status: '200' });

    expect(adapter.increment).toHaveBeenCalledWith('req', 2, {
      status: '200',
    });
  } finally {
    unsubscribe();
  }

  expect(metrics.hasSubscribers()).toBe(false);
});

test('metrics: copies of the package report an adapter error once', async () => {
  const emitWarning = vi
    .spyOn(process, 'emitWarning')
    .mockImplementation(() => {});
  vi.resetModules();
  const copy = (await import('../index.js?reported' as string)) as {
    metrics: Metrics;
  };
  const fail = () => {
    throw new Error('metrics are down');
  };
  const unsubscribe = metrics.subscribe({
    increment: fail,
    gauge: fail,
    distribution: fail,
    timing: fail,
  });
  try {
    metrics.increment('a');
    copy.metrics.increment('b');

    expect(emitWarning).toHaveBeenCalledOnce();
  } finally {
    unsubscribe();
    emitWarning.mockRestore();
  }
});

test('metrics: a new Metrics does not share the adapters', () => {
  const adapter = createAdapter();
  const unsubscribe = new Metrics().subscribe(adapter);
  try {
    expect(metrics.hasSubscribers()).toBe(false);
  } finally {
    unsubscribe();
  }
});

test('Metrics: calls adapter methods with the adapter as this', () => {
  const m = new Metrics();
  const calls: unknown[] = [];
  class Adapter {
    increment() {
      calls.push(this);
    }

    gauge() {}
    distribution() {}
    timing() {}
  }
  const adapter = new Adapter();
  m.subscribe(adapter);
  m.increment('req');

  expect(calls).toEqual([adapter]);
});

test.each(['increment', 'gauge', 'distribution', 'timing'] as const)(
  'Metrics: an adapter that throws in %s does not stop the others',
  (method) => {
    const emitWarning = vi
      .spyOn(process, 'emitWarning')
      .mockImplementation(() => {});
    try {
      const m = new Metrics();
      const error = new Error('metrics are down');
      class BrokenAdapter {
        increment() {
          throw error;
        }

        gauge() {
          throw error;
        }

        distribution() {
          throw error;
        }

        timing() {
          throw error;
        }
      }
      const after = createAdapter();
      m.subscribe(new BrokenAdapter());
      m.subscribe(after);

      expect(() => m[method]('req', 1)).not.toThrow();
      expect(after[method]).toHaveBeenCalledWith('req', 1, undefined);

      expect(emitWarning).toHaveBeenCalledOnce();

      const [warning] = emitWarning.mock.calls[0] as [Error];

      expect(warning.name).toBe('MetricsAdapterWarning');
      expect(warning.message).toBe(
        `@devmoods/observability: metrics adapter BrokenAdapter threw in ${method}("req"): metrics are down. The metric was not recorded by this adapter. Later errors from it are not reported.`,
      );
      expect(warning.cause).toBe(error);
    } finally {
      emitWarning.mockRestore();
    }
  },
);

test('Metrics: an error that cannot be shown as text is still caught', () => {
  const emitWarning = vi
    .spyOn(process, 'emitWarning')
    .mockImplementation(() => {});
  try {
    const m = new Metrics();
    const thrown = Object.create(null);
    const fail = () => {
      throw thrown;
    };
    m.subscribe({
      increment: fail,
      gauge: fail,
      distribution: fail,
      timing: fail,
    });

    expect(() => m.gauge('mem', 1)).not.toThrow();

    const [warning] = emitWarning.mock.calls[0] as [Error];

    expect(warning.message).toBe(
      '@devmoods/observability: metrics adapter Object threw in gauge("mem"): an error that cannot be shown as text. The metric was not recorded by this adapter. Later errors from it are not reported.',
    );
    expect(warning.cause).toBe(thrown);
  } finally {
    emitWarning.mockRestore();
  }
});

test('Metrics: an adapter without a method does not stop the others', () => {
  const emitWarning = vi
    .spyOn(process, 'emitWarning')
    .mockImplementation(() => {});
  try {
    const m = new Metrics();
    // Like an adapter written for another version of this package
    const { timing: _, ...old } = createAdapter();
    const after = createAdapter();
    m.subscribe(old as unknown as MetricsAdapter);
    m.subscribe(after);

    expect(() => m.timing('db.query', 3)).not.toThrow();
    expect(after.timing).toHaveBeenCalledWith('db.query', 3, undefined);
    expect(emitWarning).toHaveBeenCalledOnce();
  } finally {
    emitWarning.mockRestore();
  }
});

test('Metrics: reports only the first error of each adapter', () => {
  const emitWarning = vi
    .spyOn(process, 'emitWarning')
    .mockImplementation(() => {});
  try {
    const m = new Metrics();
    const fail = () => {
      // oxlint-disable-next-line no-throw-literal
      throw 'not an error';
    };
    const broken = {
      increment: fail,
      gauge: fail,
      distribution: fail,
      timing: fail,
    };
    const nullProto = Object.assign(Object.create(null), broken);
    m.subscribe(broken);
    m.subscribe(nullProto);

    m.increment('a');
    m.timing('b', 3);
    m.subscribe(broken);
    m.gauge('c', 1);

    expect(
      emitWarning.mock.calls.map(([warning]) => (warning as Error).message),
    ).toEqual([
      '@devmoods/observability: metrics adapter Object threw in increment("a"): not an error. The metric was not recorded by this adapter. Later errors from it are not reported.',
      '@devmoods/observability: metrics adapter anonymous threw in increment("a"): not an error. The metric was not recorded by this adapter. Later errors from it are not reported.',
    ]);
  } finally {
    emitWarning.mockRestore();
  }
});
