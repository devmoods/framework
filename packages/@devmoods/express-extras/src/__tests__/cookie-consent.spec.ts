import { cookieConsent } from '../cookie-consent.js';
import { before } from '../middleware.js';
import { createRouter } from '../router.js';
import { createTestClient } from '../vitest/index.js';

test('cookieConsent', async () => {
  const onConsent = vi.fn();

  const app = createRouter();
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

  // GET / reads the persisted consents from the cookie
  response = await client.get('/');

  await expect(response).toMatchResponse(200, { consents: ['analytics'] });

  response = await client.post('/', {
    body: JSON.stringify({
      consents: [],
    }),
  });

  await expect(response).toMatchResponse(200, { consents: [] });

  response = await client.get('/');

  await expect(response).toMatchResponse(200, { consents: [] });

  // Failed onConsent must not set the cookie
  onConsent.mockRejectedValueOnce(new Error('save failed'));
  response = await client.post('/', {
    body: JSON.stringify({
      consents: ['marketing'],
    }),
  });

  await expect(response).toMatchResponse(500);
  expect(response.headers.get('set-cookie')).toBeNull();
  await expect(client.get('/')).resolves.toMatchResponse(200, { consents: [] });

  response = await client.post('/', {
    body: JSON.stringify({}),
  });

  await expect(response).toMatchResponse(400);
  expect(response.headers.get('set-cookie')).toBeNull();

  expect(onConsent).toHaveBeenCalledTimes(3);
  expect(onConsent).toHaveBeenCalledWith(['analytics']);
});
