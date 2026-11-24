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

export const redis: ReturnType<typeof createRedis> = createRedis();

/** Redis and not Faktory, so there is one service less to run. */
export const jobs = createJobs({
  queues: ['default'],
  backend: new RedisJobBackend(redis),
});

export const events = new RedisEventStreamBackend(redis);
