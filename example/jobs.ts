import { delay } from '@devmoods/fetch';

import { jobs } from './setup.js';
import { type SendEmailOptions, getLogger } from '../src/index.js';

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
