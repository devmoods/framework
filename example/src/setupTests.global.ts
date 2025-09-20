// eslint-disable-next-line import/order
import './config.js';

import { execFileSync } from 'node:child_process';

import { postgres } from './api/setup.js';

export async function setup() {
  await postgres.clear(true);

  execFileSync('pnpm', ['run', 'manage', 'migrate', 'up']);
}

export async function teardown() {}
