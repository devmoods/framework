import type Stripe from 'stripe';

import { type SendEmailOptions, getLogger } from '@devmoods/express-extras';
import { delay } from '@devmoods/fetch';

import { email, jobs, slack } from './setup.js';

const logger = getLogger();

export const pingJob = jobs.job<void>(async function ping() {
  await delay(Math.random() * 2000);
  logger.info('PONG');
});

export const sendEmailJob = jobs.job(
  { queue: 'example-critical' },
  async function sendEmail(options: SendEmailOptions) {
    await email.send(options);
  },
);

interface PostSlackMessageJobOptions {
  message: string;
}

export const postSlackMessageJob = jobs.job(
  {},
  function postSlackMessage({ message }: PostSlackMessageJobOptions) {
    return slack.postMessage(message);
  },
);

export const processStripeWebhookJob = jobs.job(
  async function processStripeWebhookJob(event: Stripe.Event) {
    const { updateStripeSubscription } = await import('./subscriptions.js');

    if (!event.data.object) {
      return;
    }

    const { customer: customerId } = event.data.object as {
      customer: string | null;
    };

    if (typeof customerId !== 'string') {
      return;
    }

    return updateStripeSubscription(customerId);
  },
);
