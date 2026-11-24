// oxlint-disable-next-line import/order
import './config.js';
import { extendMatchers, failOnConsole } from '@devmoods/express-extras/vitest';

import { memoryCache, redis } from './api/setup.js';

failOnConsole();
extendMatchers(expect);

beforeEach(async () => {
  // Imported here and not at the top, so the test file can mock what they use.
  const [{ reviewRateLimit }, { userRateLimit }] = await Promise.all([
    import('./api/cabins.js'),
    import('./api/users.js'),
  ]);
  await redis.connect();
  await userRateLimit.clearAll();
  await reviewRateLimit.clearAll();
  await memoryCache.clear();
});

afterEach(async () => {
  await redis.close();
});
