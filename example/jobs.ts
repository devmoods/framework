import { delay } from '@devmoods/fetch';

import { getLogger } from '../src/logger.js';
import { jobs } from './setup.js';

const logger = getLogger();

export const pingJob = jobs.job(async function ping() {
  await delay(Math.random() * 2000);
  logger.info('PONG');
});
