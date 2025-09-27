import express from 'express';

import { cookieConsent } from '../cookie-consent.js';
import { before } from '../middleware.js';
import { createTestClient } from '../vitest/index.js';

test('cookieConsent', async () => {
  const onConsent = vi.fn();

  const app = express();
  app.use(before());
  app.use(cookieConsent({ onConsent }));

  const apiClient = await createTestClient(app);

  let response = await apiClient.get('/');
  expect(response).toMatchResponse(200, { consents: [] });

  response = await apiClient.post('/', {
    body: JSON.stringify({
      consents: ['analytics'],
    }),
  });
  expect(response).toMatchResponse(200, { consents: ['analytics'] });

  response = await apiClient.post('/', {
    body: JSON.stringify({
      consents: [],
    }),
  });

  expect(response).toMatchResponse(200, { consents: [] });

  expect(onConsent).toHaveBeenCalledWith(['analytics']);
});
