import { delay } from '@devmoods/fetch';

import { type SendEmailOptions, getLogger } from '../src/index.js';
import { jobs } from './setup.js';

const logger = getLogger();

export const pingJob = jobs.job(async function ping() {
  await delay(Math.random() * 2000);
  logger.info('PONG');
});

export const sendEmailJob = jobs.job(async function sendEmail(
  options: SendEmailOptions,
) {
  logger.info('sending email', { email: options });
});
