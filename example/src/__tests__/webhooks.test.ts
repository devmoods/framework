import { config } from '@devmoods/config';
import { createTestClient } from '@devmoods/express-extras/vitest';
import stripe from 'stripe';

import { createServer } from '../api/index.js';

test('POST /webhooks/stripe', async () => {
  const { app } = await createServer();
  const client = await createTestClient(app);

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
