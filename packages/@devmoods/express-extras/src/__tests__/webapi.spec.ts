import express from 'express';

import { before, route } from '../middleware.js';
import { createTestClient } from '../vitest/index.js';
import { createFetchRequest } from '../webapi.js';

test('createFetchRequest', async () => {
  const app = express();
  app.use(before());

  let expressRequest: express.Request | null = null;
  let expressResponse: express.Response | null = null;
  app.get(
    '/',
    route((req, res) => {
      expressResponse = res;
      expressRequest = req;
      return 201;
    }),
  );
  app.post(
    '/',
    route((req, res) => {
      expressResponse = res;
      expressRequest = req;
      return 201;
    }),
  );
  const client = await createTestClient(app);
  await client.get('/');

  let fetchRequest = createFetchRequest(
    expressRequest as unknown as express.Request,
    expressResponse as unknown as express.Response,
  );
  expect(fetchRequest.method).toEqual('GET');
  expect(fetchRequest.url).toEqual(expect.stringMatching('http://localhost:*'));
  expect(fetchRequest.body).toEqual(null);

  await client.post('/', {
    headers: {
      Authorization: 'Bearer 123456',
    },
    body: JSON.stringify({ message: 'Hello world!' }),
  });

  fetchRequest = createFetchRequest(
    expressRequest as unknown as express.Request,
    expressResponse as unknown as express.Response,
  );
  expect(fetchRequest.method).toEqual('POST');
  expect(fetchRequest.url).toEqual(expect.stringMatching('http://localhost:*'));
  expect(fetchRequest.headers.get('content-type')).toEqual('application/json');
  expect(fetchRequest.headers.get('authorization')).toEqual('Bearer 123456');
  expect(fetchRequest.body).not.toEqual(null);
});
