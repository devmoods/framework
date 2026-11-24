// oxlint-disable-next-line import/order
import './config.js';
import { extendMatchers, failOnConsole } from '@devmoods/express-extras/vitest';

import { memoryCache, redis } from './api/setup.js';

failOnConsole();
extendMatchers(expect);

beforeEach(async () => {
  // Imported here and not at the top, so the test file can mock what they use.
  const [{ reviewRateLimit }, { authIpLimit }, { userRateLimit }] =
    await Promise.all([
      import('./api/cabins.js'),
      import('./api/rateLimits.js'),
      import('./api/users.js'),
    ]);
  await redis.connect();
  // Only the limits by address: all tests have the same one.
  await authIpLimit.clearAll();
  await userRateLimit.clearAll();
  await reviewRateLimit.clearAll();
  await memoryCache.clear();
});

afterEach(async () => {
  await redis.close();
});
