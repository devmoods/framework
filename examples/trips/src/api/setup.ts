import {
  createEmail,
  createJobs,
  createPostgres,
  createRedis,
  RedisEventStreamBackend,
  RedisJobBackend,
} from '@devmoods/express-extras';

export const email: ReturnType<typeof createEmail> = createEmail();

export const postgres = createPostgres();

/** A request should fail, not hang, when Redis stalls. */
export const redis: ReturnType<typeof createRedis> = createRedis({
  commandTimeoutMs: 2000,
});

/**
 * Redis and not Faktory, so there is one service less to run. The jobs send
 * emails and mostly wait on SMTP, so a few run at the same time.
 */
export const jobs = createJobs({
  queues: ['default'],
  backend: new RedisJobBackend(redis, { concurrency: 5 }),
});

export const events = new RedisEventStreamBackend(redis);
