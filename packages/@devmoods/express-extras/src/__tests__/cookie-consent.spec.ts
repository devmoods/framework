import express from 'express';

import { cookieConsent } from '../cookie-consent.js';
import { before } from '../middleware.js';
import { createTestClient } from '../vitest/index.js';

test('cookieConsent', async () => {
  const onConsent = vi.fn();

  const app = express();
  app.use(before());
  app.use(cookieConsent({ onConsent }));

  const client = await createTestClient(app);

  let response = await client.get('/');
  await expect(response).toMatchResponse(200, { consents: [] });

  response = await client.post('/', {
    body: JSON.stringify({
      consents: ['analytics'],
    }),
  });
  await expect(response).toMatchResponse(200, { consents: ['analytics'] });

  response = await client.post('/', {
    body: JSON.stringify({
      consents: [],
    }),
  });

  await expect(response).toMatchResponse(200, { consents: [] });

  response = await client.post('/', {
    body: JSON.stringify({}),
  });
  await expect(response).toMatchResponse(400);
  expect(response.headers.get('set-cookie')).toBeNull();

  expect(onConsent).toHaveBeenCalledTimes(2);
  expect(onConsent).toHaveBeenCalledWith(['analytics']);
});
