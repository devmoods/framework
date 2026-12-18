import { pubsubTraceChannel } from '../channels.js';

/**
 * Leaves the backend out of the trace check (see pubsubTraceCollector.ts):
 * for a test whose fakes do what the model does not, like a Redis that
 * answers commands out of order.
 */
export function outOfModel(backend: object, reason: string) {
  pubsubTraceChannel.publish({ step: 'outOfModel', reason, source: backend });
}
