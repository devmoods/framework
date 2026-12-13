import {
  createEmail,
  createJobs,
  createPostgres,
  createRedis,
  PostgresJobBackend,
} from '@devmoods/express-extras';

export const email: ReturnType<typeof createEmail> = createEmail();

export const postgres = createPostgres();

/** A request should fail, not hang, when Redis stalls. */
export const redis: ReturnType<typeof createRedis> = createRedis({
  commandTimeoutMs: 2000,
});

/**
 * In PostgreSQL, so a job added in a transaction is saved with it: the email
 * about a task is only sent when the task is saved.
 */
export const jobBackend = new PostgresJobBackend(postgres, { concurrency: 5 });

export const jobs = createJobs({ queues: ['default'], backend: jobBackend });
