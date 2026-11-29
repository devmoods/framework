import {
  createCache,
  createEmail,
  createEventStream,
  createJobs,
  createMemoryCacheAdapter,
  createPostgres,
  createRedis,
  createRedisCacheAdapter,
  createSlack,
  RedisEventStreamBackend,
} from '@devmoods/express-extras';
import { type } from 'arktype';

export const email: ReturnType<typeof createEmail> = createEmail();

export const postgres = createPostgres();

/** A request should fail, not hang, when Redis stalls. */
export const redis: ReturnType<typeof createRedis> = createRedis({
  commandTimeoutMs: 2000,
});

export const redisCache = createCache(createRedisCacheAdapter(redis));

export const memoryCache = createCache(createMemoryCacheAdapter());

export const slack = createSlack();

export const jobs = createJobs({
  queues: ['varde', 'varde-critical'],
});

const eventStreamSchema = type({
  type: "'availabilityChanged' | 'reviewsChanged'",
  slug: 'string',
});

/** Live updates. One channel per cabin: `cabin:<slug>`. */
export const eventStream = createEventStream<
  `cabin:${string}`,
  typeof eventStreamSchema
>(new RedisEventStreamBackend(redis), { schema: eventStreamSchema });
