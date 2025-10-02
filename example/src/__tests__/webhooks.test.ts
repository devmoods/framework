import { config } from '@devmoods/config';
import { createTestClient } from '@devmoods/express-extras/vitest';
import stripe from 'stripe';

import { createServer } from '../api/index.js';

test.skipIf(() => process.env.CI)('POST /webhooks/stripe', async () => {
  const server = await createServer();
  const client = await createTestClient(server);

  const payloadString = JSON.stringify({ message: 'Hello world!' }, null, 2);

  const header = stripe.webhooks.generateTestHeaderString({
    payload: payloadString,
    secret: config.STRIPE_WEBHOOK_SECRET,
  });

  const response = await client.post('/webhooks/stripe', {
    body: payloadString,
    headers: {
      'stripe-signature': header,
    },
  });

  expect(response).toMatchResponse(200, {
    received: true,
  });
});
