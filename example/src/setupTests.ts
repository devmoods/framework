// eslint-disable-next-line import/order
import './config.js';

import { extendMatchers, failOnConsole } from '@devmoods/express-extras/vitest';

import { redis } from './api/setup.js';
import { userRateLimit } from './api/users.js';

failOnConsole();
extendMatchers(expect);

beforeEach(async () => {
  await redis.connect();
  await userRateLimit.clearAll();
});

afterEach(async () => {
  await redis.close();
});
