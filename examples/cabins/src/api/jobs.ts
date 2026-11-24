import type Stripe from 'stripe';

import { type SendEmailOptions, getLogger } from '@devmoods/express-extras';

import { email, jobs, slack } from './setup.js';

const logger = getLogger();

/** Shows that the queue takes jobs. The health check adds it. */
export const pingJob = jobs.job<void>(async function ping() {
  logger.info('PONG');
});

export const sendEmailJob = jobs.job(
  { queue: 'varde-critical' },
  async function sendEmail(options: SendEmailOptions) {
    await email.send(options);
  },
);

export const postSlackMessageJob = jobs.job(function postSlackMessage({
  message,
}: {
  message: string;
}) {
  return slack.postMessage(message);
});

export const processStripeWebhookJob = jobs.job(
  async function processStripeWebhook(event: Stripe.Event) {
    const { syncMembership } = await import('./membership.js');

    const { customer } = event.data.object as { customer?: unknown };
    if (typeof customer === 'string') {
      await syncMembership(customer);
    }
  },
);
