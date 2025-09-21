// eslint-disable-next-line import/order
import './config.js';

import { execFileSync } from 'node:child_process';

import { postgres } from './api/setup.js';

export async function setup() {
  await postgres.query('DROP SCHEMA public CASCADE');
  await postgres.query('CREATE SCHEMA public');

  execFileSync('pnpm', ['run', 'manage', 'migrate', 'up']);
}

export async function teardown() {}
