import { delay } from '@devmoods/fetch';

import { jobs, slack } from './setup.js';
import { type SendEmailOptions, getLogger } from '../../dist/index.js';

const logger = getLogger();

export const pingJob = jobs.job(async function ping() {
  await delay(Math.random() * 2000);
  logger.info('PONG');
});

export const sendEmailJob = jobs.job(async function sendEmail(
  options: SendEmailOptions,
) {
  await delay(5000);
  logger.info('sending email', { email: options });
});

interface PostSlackMessageJobOptions {
  message: string;
}

export const postSlackMessageJob = jobs.job(function postSlackMessage({
  message,
}: PostSlackMessageJobOptions) {
  return slack.postMessage(message);
});
