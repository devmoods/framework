import express from 'express';
import request from 'supertest';

import { before, route } from '../middleware.js';
import { createFetchRequest } from '../webapi.js';

test('createFetchRequest', async () => {
  const app = express();
  app.use(before());

  let expressRequest: express.Request | null = null;

  app.get(
    '/',
    route((req) => {
      expressRequest = req;
      return 201;
    }),
  );
  app.post(
    '/',
    route((req) => {
      expressRequest = req;
      return 201;
    }),
  );
  await request(app).get('/').send();

  let fetchRequest = createFetchRequest(
    expressRequest as unknown as express.Request,
  );
  expect(fetchRequest.method).toEqual('GET');
  expect(fetchRequest.url).toEqual(expect.stringMatching('http://127.0.0.1:*'));
  expect(fetchRequest.body).toEqual(null);

  await request(app)
    .post('/')
    .set('Authorization', 'Bearer 123456')
    .send({ message: 'Hello world!' });

  fetchRequest = createFetchRequest(
    expressRequest as unknown as express.Request,
  );
  expect(fetchRequest.method).toEqual('POST');
  expect(fetchRequest.url).toEqual(expect.stringMatching('http://127.0.0.1:*'));
  expect(fetchRequest.headers.get('content-type')).toEqual('application/json');
  expect(fetchRequest.headers.get('authorization')).toEqual('Bearer 123456');
  expect(fetchRequest.body).not.toEqual(null);
});
