/**
 * Start a high resolution timer
 */
export function startTimer() {
  let start = process.hrtime.bigint();
  return {
    /**
     * Reset the timer
     */
    reset() {
      start = process.hrtime.bigint();
    },
    /**
     * Get duration in seconds
     */
    getDuration() {
      return Number(process.hrtime.bigint() - start) / 1e9;
    },
  };
}

export interface LoggerAdapter {
  captureError(error: Error | null, attributes?: Record<string, any>): void;
  write(chunk: Record<string, any>): boolean;
}

export type MetricAttributes = Record<string, string | number | boolean>;

/**
 * Common interface for metric tracking backends (Prometheus, Sentry, etc.).
 * Inspired by Node.js diagnostics channels — adapters subscribe to a shared
 * metrics channel and receive all published measurements.
 */
export interface MetricsAdapter {
  /** Increment a monotonic counter */
  increment(name: string, value?: number, attributes?: MetricAttributes): void;
  /** Record the current value of a gauge */
  gauge(name: string, value: number, attributes?: MetricAttributes): void;
  /** Record a sample in a distribution/histogram */
  distribution(
    name: string,
    value: number,
    attributes?: MetricAttributes,
  ): void;
  /** Record a timing in milliseconds */
  timing(name: string, value: number, attributes?: MetricAttributes): void;
}

type Method = keyof MetricsAdapter;

// Adapters that threw once. Only the first error of each is reported, so a
// broken adapter does not write a warning for every request. Shared by all
// copies of this package, like the adapters below. Other versions read it
// too: keep it a WeakSet of MetricsAdapter.
const reported: WeakSet<MetricsAdapter> = ((globalThis as any)[
  Symbol.for('@devmoods/observability/metrics-reported')
] ??= new WeakSet());

function reportError(
  adapter: MetricsAdapter,
  method: Method,
  name: string,
  error: unknown,
) {
  if (reported.has(adapter)) {
    return;
  }
  reported.add(adapter);
  const adapterName = adapter.constructor?.name || 'anonymous';
  let message: string;
  try {
    message = error instanceof Error ? error.message : String(error);
  } catch {
    // Like a thrown Object.create(null), which has no toString()
    message = 'an error that cannot be shown as text';
  }
  const warning = new Error(
    `@devmoods/observability: metrics adapter ${adapterName} threw in ${method}("${name}"): ${message}. The metric was not recorded by this adapter. Later errors from it are not reported.`,
    { cause: error },
  );
  warning.name = 'MetricsAdapterWarning';
  process.emitWarning(warning);
}

let sharedMetrics: (adapters: Set<MetricsAdapter>) => Metrics;

/**
 * A publish/subscribe metrics channel. Adapters register via `subscribe` and
 * receive all subsequent measurements. Unsubscribe by calling the returned
 * dispose function — the same pattern as `diagnostics_channel.subscribe`.
 *
 * An adapter that throws does not stop the other adapters, and the error does
 * not reach the code that records the metric. The first error of each adapter
 * is reported with `process.emitWarning()` as a `MetricsAdapterWarning`.
 */
export class Metrics implements MetricsAdapter {
  #adapters = new Set<MetricsAdapter>();

  static {
    sharedMetrics = (adapters) => {
      const instance = new Metrics();
      instance.#adapters = adapters;
      return instance;
    };
  }

  subscribe(adapter: MetricsAdapter): () => void {
    this.#adapters.add(adapter);
    return () => {
      this.#adapters.delete(adapter);
    };
  }

  hasSubscribers(): boolean {
    return this.#adapters.size > 0;
  }

  #dispatch(
    method: Method,
    name: string,
    record: (adapter: MetricsAdapter) => void,
  ): void {
    for (const adapter of this.#adapters) {
      try {
        record(adapter);
      } catch (error) {
        reportError(adapter, method, name, error);
      }
    }
  }

  increment(name: string, value = 1, attributes?: MetricAttributes): void {
    this.#dispatch('increment', name, (adapter) =>
      adapter.increment(name, value, attributes),
    );
  }

  gauge(name: string, value: number, attributes?: MetricAttributes): void {
    this.#dispatch('gauge', name, (adapter) =>
      adapter.gauge(name, value, attributes),
    );
  }

  distribution(
    name: string,
    value: number,
    attributes?: MetricAttributes,
  ): void {
    this.#dispatch('distribution', name, (adapter) =>
      adapter.distribution(name, value, attributes),
    );
  }

  timing(name: string, value: number, attributes?: MetricAttributes): void {
    this.#dispatch('timing', name, (adapter) =>
      adapter.timing(name, value, attributes),
    );
  }
}

// The adapters of the default instance are kept on globalThis, so all copies
// of this package in the process share them. Two copies get installed when
// the versions that libraries ask for do not match. Without this, metrics
// recorded on one copy would not reach adapters subscribed on the other.
// Other versions read this Set too: keep it a Set of MetricsAdapter. An
// adapter from a version without a method throws a TypeError, which is
// caught and reported like any other adapter error.
const sharedAdapters: Set<MetricsAdapter> = ((globalThis as any)[
  Symbol.for('@devmoods/observability/metrics')
] ??= new Set());

/**
 * The default metrics channel. Libraries record on it and apps subscribe
 * their adapters to it. It is shared by all copies of
 * `@devmoods/observability` in the process.
 */
export const metrics = sharedMetrics(sharedAdapters);
