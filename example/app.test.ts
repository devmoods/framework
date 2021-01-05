import 'isomorphic-fetch';

import request from 'supertest';

import { app, onShutdown, postgres } from './app';

beforeAll(async () => {
  await postgres.clear(true);
  await postgres.withConnection(async (query) => {
    await query.insert(
      'CREATE TABLE posts (id SERIAL PRIMARY KEY, title text, content text)'
    );
  });
});

afterAll(onShutdown);

test('show posts', async () => {
  const response = await request(app).get('/');

  expect(response.body).toHaveLength(0);
});

test('validate post body', async () => {
  const response = await request(app).post('/posts').send({
    title: 'Hello World',
  });

  expect(response.status).toEqual(400);
  expect(response.body).toMatchInlineSnapshot(`
    Object {
      "detail": "Invalid Params",
      "reason": Object {
        "body": Object {
          "/content": Array [
            Object {
              "args": Object {
                "missingProperty": "content",
              },
              "message": "errors.required",
            },
          ],
        },
      },
      "status": 400,
      "title": "Bad Request",
      "type": "/api/problems/bad-request",
    }
  `);
});

test('validate query', async () => {
  const response = await request(app).get('/paginated?limit=10');
  expect(response.status).toEqual(200);
});

test('return status code from route()', async () => {
  const response = await request(app).get('/return-status-code');
  expect(response.status).toEqual(202);
});

test('create post', async () => {
  const response = await request(app).post('/posts').send({
    title: 'Hello World',
    content: 'This is great',
  });

  expect(response.status).toEqual(201);
});

test('resource not found', async () => {
  const response = await request(app).get('/random-page-not-found');

  expect(response.body).toMatchInlineSnapshot(`
    Object {
      "detail": "Could not GET /random-page-not-found",
      "status": 404,
      "title": "Not Found",
      "type": "/api/problems/not-found",
    }
  `);
});

test('parse authorization header', async () => {
  let response = await request(app).get('/auth-header-no-bearer');
  expect(response.status).toEqual(200);
  expect(response.body).toEqual({ token: null });

  response = await request(app)
    .get('/auth-header-no-bearer')
    .set('Authorization', 'RandomToken');
  expect(response.status).toEqual(200);
  expect(response.body).toEqual({ token: 'RandomToken' });

  response = await request(app)
    .get('/auth-header-no-bearer')
    .set('Authorization', 'Bearer RandomToken');
  expect(response.status).toEqual(200);
  expect(response.body).toEqual({ token: 'RandomToken' });

  response = await request(app)
    .get('/auth-header-no-bearer')
    .set('Authorization', 'Invalid RandomToken');
  expect(response.status).toEqual(400);
});
