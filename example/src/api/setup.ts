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

export const redis: ReturnType<typeof createRedis> = createRedis();

export const redisCache = createCache(createRedisCacheAdapter(redis));

export const memoryCache = createCache(createMemoryCacheAdapter());

export const slack = createSlack();

export const jobs = createJobs({
  queues: ['example', 'example-critical'],
});

const eventStreamSchema = type({
  type: "'reviewsUpdated'",
}).or(
  type({
    type: "'reviewsUpdatedV2'",
  }),
);

export const eventStream = createEventStream(
  new RedisEventStreamBackend(redis),
  { schema: eventStreamSchema },
);
