import 'dotenv/config';

import { loadConfig } from '@devmoods/config';

import { postgresConfig } from './config.js';

beforeAll(() => {
  loadConfig(postgresConfig);
});
