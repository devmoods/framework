import {
  createCache,
  createEmail,
  createJobs,
  createMemoryCacheAdapter,
  createPostgres,
  createRedis,
  createRedisCacheAdapter,
  createSlack,
  extendConfig,
} from '@devmoods/express-extras';

export const config = extendConfig({
  FOO: 'BAR',
  IS_EXAMPLE: true,
});

export const email = createEmail({
  host: process.env.EMAIL_HOST,
  user: process.env.EMAIL_USER,
  pass: process.env.EMAIL_PASS,
  senderName: process.env.EMAIL_SENDER_NAME || '',
  senderAddress: process.env.EMAIL_SENDER_ADDRESS || '',
});

export const postgres = createPostgres();

export const redis: ReturnType<typeof createRedis> = createRedis();

export const redisCache = createCache(
  createRedisCacheAdapter(redis, { keyPrefix: 'example:cache:' }),
);

export const memoryCache = createCache(createMemoryCacheAdapter());

export const slack = createSlack();

export const jobs = createJobs({ queueName: 'example' });
