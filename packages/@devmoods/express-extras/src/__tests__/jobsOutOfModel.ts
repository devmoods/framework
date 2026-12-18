import {
  PostgresJobBackend,
  postgresJobsTraceChannel,
} from '../postgres-jobs.js';
import { type RedisJobBackend, redisJobsTraceChannel } from '../redis-jobs.js';

/**
 * Leaves the backend out of the trace check of this test (see
 * traceCollector.ts): for a test that changes jobs by hand, or whose fakes
 * do what the model does not.
 */
export function jobsOutOfModel(
  backend: PostgresJobBackend | RedisJobBackend,
  reason: string,
) {
  const channel =
    backend instanceof PostgresJobBackend
      ? postgresJobsTraceChannel
      : redisJobsTraceChannel;
  channel.publish({ step: 'outOfModel', reason, source: backend });
}
