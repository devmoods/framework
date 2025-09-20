// eslint-disable-next-line import/order
import './config.js';

import { extendMatchers, failOnConsole } from '@devmoods/express-extras/vitest';

import { redis } from './api/setup.js';

failOnConsole();
extendMatchers(expect);

beforeEach(async () => {
  await redis.connect();
});

afterEach(async () => {
  await redis.close();
});
