import { overrideConfig } from '@devmoods/config';
import { createTestClient } from '@devmoods/express-extras/vitest';
import Stripe from 'stripe';

import type * as JobsModule from '../api/jobs.js';

import { createServer } from '../api/index.js';
import { processStripeWebhookJob } from '../api/jobs.js';

vi.mock('../api/jobs.js', async (importOriginal) => {
  const original = await importOriginal<typeof JobsModule>();
  return {
    ...original,
    processStripeWebhookJob: {
      ...original.processStripeWebhookJob,
      delay: vi.fn(),
    },
  };
});

const secret = 'whsec_test';

beforeEach(() => {
  onTestFinished(overrideConfig({ STRIPE_WEBHOOK_SECRET: secret }));
});

async function send(type: string, signWith = secret) {
  const client = await createTestClient(await createServer(false));
  const payload = JSON.stringify({ id: 'evt_1', type, data: { object: {} } });
  return client.post('/webhooks/stripe', {
    body: payload,
    headers: {
      'stripe-signature': Stripe.webhooks.generateTestHeaderString({
        payload,
        secret: signWith,
      }),
    },
  });
}

test('POST /webhooks/stripe queues the events we use', async () => {
  await expect(await send('customer.subscription.updated')).toMatchResponse(
    200,
    {
      received: true,
    },
  );
  expect(processStripeWebhookJob.delay).toHaveBeenCalledTimes(1);

  await expect(await send('customer.created')).toMatchResponse(200);
  expect(processStripeWebhookJob.delay).toHaveBeenCalledTimes(1);
});

test('POST /webhooks/stripe checks the signature', async () => {
  await expect(
    await send('customer.subscription.updated', 'whsec_wrong'),
  ).toMatchResponse(400);
  expect(processStripeWebhookJob.delay).not.toHaveBeenCalled();
});
