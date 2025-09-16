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
  extendConfig,
  readEnv,
} from '@devmoods/express-extras';
import { type } from 'arktype';

export const config = extendConfig({
  FOO: 'BAR',
  IS_EXAMPLE: true,
  STRIPE_SECRET_KEY: readEnv('STRIPE_SECRET_KEY', ''),
  STRIPE_WEBHOOK_SECRET: readEnv('STRIPE_WEBHOOK_SECRET', ''),
  GOOGLE_CLIENT_ID: readEnv('GOOGLE_CLIENT_ID', ''),
  GOOGLE_CLIENT_SECRET: readEnv('GOOGLE_CLIENT_SECRET', ''),
});

export const email: ReturnType<typeof createEmail> = createEmail();

export const postgres = createPostgres();

export const redis: ReturnType<typeof createRedis> = createRedis();

export const redisCache = createCache(createRedisCacheAdapter(redis));

export const memoryCache = createCache(createMemoryCacheAdapter());

export const slack = createSlack();

export const jobs = createJobs({ queueName: 'example' });

const eventStreamSchema = type({
  type: "'reviewsUpdated'",
}).or(
  type({
    type: "'reviewsUpdatedV2'",
  }),
);

export const eventStream = createEventStream(redis, eventStreamSchema);
