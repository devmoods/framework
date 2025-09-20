import express from 'express';
import request from 'supertest';

import { cookieConsent } from '../cookie-consent.js';
import { before } from '../middleware.js';

test('cookieConsent', async () => {
  const app = express();
  app.use(before());
  app.use(
    cookieConsent({
      onConsent() {},
    }),
  );

  const agent = request.agent(app);

  let response = await agent.get('/');
  expect(response.status).toBe(200);
  expect(response.body).toEqual({
    consents: [],
  });

  response = await agent.post('/').send({
    consents: ['analytics'],
  });
  expect(response.status).toBe(200);
  expect(response.body).toEqual({ consents: ['analytics'] });

  response = await agent.post('/').send({
    consents: [],
  });
  expect(response.status).toBe(200);
  expect(response.body).toEqual({ consents: [] });
});
