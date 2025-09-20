import { loadConfig } from '@devmoods/typed-config';

import { postgresConfig } from './config.js';

beforeAll(() => {
  loadConfig(postgresConfig);
});
