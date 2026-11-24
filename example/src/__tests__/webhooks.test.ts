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
    timestamp: Date.now(),
    scheme: 'v1',
    signature: '1234567890',
    cryptoProvider: new stripe.CryptoProvider(),
  });

  const response = await client.post('/webhooks/stripe', {
    body: payloadString,
    headers: {
      'stripe-signature': header,
    },
  });

  await expect(response).toMatchResponse(200, {
    received: true,
  });
});
