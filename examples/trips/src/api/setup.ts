import {
  createEmail,
  createJobs,
  createPostgres,
  createRedis,
  PostgresJobBackend,
  RedisEventStreamBackend,
} from '@devmoods/express-extras';

export const email: ReturnType<typeof createEmail> = createEmail();

export const postgres = createPostgres();

/** A request should fail, not hang, when Redis stalls. */
export const redis: ReturnType<typeof createRedis> = createRedis({
  commandTimeoutMs: 2000,
});

/**
 * In PostgreSQL and not Faktory, so there is one service less to run, and a
 * job added in a transaction is saved with it. The table is in
 * `db/migrations/4_jobs.sql`. The jobs send emails and mostly wait on SMTP, so
 * a few run at the same time.
 */
export const jobBackend = new PostgresJobBackend(postgres, { concurrency: 5 });

export const jobs = createJobs({ queues: ['default'], backend: jobBackend });

export const events = new RedisEventStreamBackend(redis);
