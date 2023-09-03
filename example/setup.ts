import {
  createCache,
  createEmail,
  createJobs,
  createMemoryCacheAdapter,
  createPostgres,
  createRedis,
  createRedisCacheAdapter,
  createSentry,
  createSlack,
} from '../src/index.js';

export const sentry = createSentry();

export const email = createEmail({
  host: process.env.EMAIL_HOST,
  user: process.env.EMAIL_USER,
  pass: process.env.EMAIL_PASS,
  senderName: process.env.EMAIL_SENDER_NAME || '',
  senderAddress: process.env.EMAIL_SENDER_ADDRESS || '',
});

export const postgres = createPostgres({
  url: 'postgresql://localhost:5432/express_extras_example',
});

export const redis = createRedis();

export const redisCache = createCache(
  createRedisCacheAdapter(redis, { keyPrefix: 'example:cache:' }),
);

export const memoryCache = createCache(createMemoryCacheAdapter());

export const slack = createSlack();

export const jobs = createJobs({ queueName: 'example' });
