/**
 * Start a high resolution timer
 */
export function startTimer() {
  let start = process.hrtime();
  return {
    /**
     * Reset the timer
     */
    reset() {
      start = process.hrtime();
    },
    /**
     * Get duration in seconds
     */
    getDuration() {
      const elapsed = process.hrtime(start);
      return (elapsed[0] * 1e9 + elapsed[1]) / 1e9;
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

/**
 * A publish/subscribe metrics channel. Adapters register via `subscribe` and
 * receive all subsequent measurements. Unsubscribe by calling the returned
 * dispose function — the same pattern as `diagnostics_channel.subscribe`.
 */
export class Metrics implements MetricsAdapter {
  readonly #adapters = new Set<MetricsAdapter>();

  subscribe(adapter: MetricsAdapter): () => void {
    this.#adapters.add(adapter);
    return () => {
      this.#adapters.delete(adapter);
    };
  }

  hasSubscribers(): boolean {
    return this.#adapters.size > 0;
  }

  increment(name: string, value = 1, attributes?: MetricAttributes): void {
    for (const adapter of this.#adapters) {
      adapter.increment(name, value, attributes);
    }
  }

  gauge(name: string, value: number, attributes?: MetricAttributes): void {
    for (const adapter of this.#adapters) {
      adapter.gauge(name, value, attributes);
    }
  }

  distribution(
    name: string,
    value: number,
    attributes?: MetricAttributes,
  ): void {
    for (const adapter of this.#adapters) {
      adapter.distribution(name, value, attributes);
    }
  }

  timing(name: string, value: number, attributes?: MetricAttributes): void {
    for (const adapter of this.#adapters) {
      adapter.timing(name, value, attributes);
    }
  }
}

export const metrics = new Metrics();
