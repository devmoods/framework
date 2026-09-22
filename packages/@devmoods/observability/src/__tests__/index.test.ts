import { Metrics, metrics, startTimer } from '../index.js';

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
