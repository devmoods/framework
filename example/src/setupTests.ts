import 'dotenv/config';

import { execFileSync } from 'node:child_process';

import { extendMatchers, failOnConsole } from '@devmoods/express-extras/vitest';

import { redis, postgres } from './api/setup.js';

failOnConsole();
extendMatchers(expect);

beforeAll(async () => {
  await postgres.clear(true);
  await execFileSync('pnpm', ['run', 'manage', 'migrate', 'up']);
  await redis.connect();
});

afterAll(async () => {
  await redis.close();
});
