import request from 'supertest';

import { app, postgres, redis } from './app';

test('show posts', async () => {
  const response = await request(app).get('/');

  expect(response.body).toHaveLength(1);
});

test('create posts', async () => {
  const response = await request(app).post('/posts').send({
    title: 'Hello',
  });

  expect(response.body.detail).toEqual('Invalid Params');
});

afterAll(async () => {
  await Promise.all([postgres.end(), redis.end()]);
});
