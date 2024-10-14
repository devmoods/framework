import { delay } from '@devmoods/fetch';
import request from 'supertest';

import { createServer } from '../app.js';
import { postgres, redis } from '../setup.js';

beforeAll(async () => {
  await postgres.clear(true);
  await postgres.withConnection(async (query) => {
    await query.insert(
      'CREATE TABLE IF NOT EXISTS posts (id SERIAL PRIMARY KEY, title text, content text)',
    );
  });
  await redis.connect();
});

afterAll(async () => {
  await redis.quit();
});

test('show posts', async () => {
  const { app } = await createServer();
  const response = await request(app).get('/');

  expect(response.body).toHaveLength(0);
});

test('validate body', async () => {
  const { app } = await createServer();

  let response = await request(app).post('/posts').send({
    title: 'Hello World',
    content: 'This is great',
  });

  expect(response.status).toEqual(201);

  response = await request(app).post('/posts').send({
    title: 'Hello World',
  });

  expect(response.status).toEqual(400);
  expect(response.body).toMatchInlineSnapshot(`
    {
      "detail": "Invalid Params",
      "reason": {
        "body": {
          "/": [
            {
              "args": {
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
  const { app } = await createServer();

  let response = await request(app).get('/paginated?limit=10');
  expect(response.status).toEqual(200);

  response = await request(app).get('/paginated?limit=51');
  expect(response.status).toEqual(400);
});

test('validate params', async () => {
  const { app } = await createServer();

  let response = await request(app).get('/params/10');
  expect(response.status).toEqual(200);

  response = await request(app).get('/params/51');
  expect(response.status).toEqual(400);
});

test('return status code from route()', async () => {
  const { app } = await createServer();

  const response = await request(app).get('/return-status-code');
  expect(response.status).toEqual(202);
});

test('create post', async () => {
  const { app } = await createServer();

  const response = await request(app).post('/posts').send({
    title: 'Hello World',
    content: 'This is great',
  });

  expect(response.status).toEqual(201);
});

test('resource not found', async () => {
  const { app } = await createServer();

  const response = await request(app).get('/random-page-not-found');

  expect(response.body).toMatchInlineSnapshot(`
    {
      "detail": "Could not GET /random-page-not-found",
      "status": 404,
      "title": "Not Found",
      "type": "/api/problems/not-found",
    }
  `);
});

test('parse authorization header', async () => {
  const { app } = await createServer();

  let response = await request(app).get('/auth-header');
  expect(response.status).toEqual(200);
  expect(response.body).toEqual({ token: null });

  response = await request(app)
    .get('/auth-header')
    .set('Authorization', 'RandomToken');
  expect(response.status).toEqual(200);
  expect(response.body).toEqual({ token: 'RandomToken' });

  response = await request(app)
    .get('/auth-header')
    .set('Authorization', 'Bearer RandomToken');
  expect(response.status).toEqual(200);
  expect(response.body).toEqual({ token: 'RandomToken' });

  response = await request(app)
    .get('/auth-header')
    .set('Authorization', 'Invalid RandomToken');
  expect(response.status).toEqual(400);
});

test('auth me', async () => {
  const { app } = await createServer();

  await request(app).post('/users').send({
    email: 'test@example.com',
    password: '12345678',
  });
  let response = await request(app).post('/auth/login').send({
    email: 'test@example.com',
    password: '12345678',
  });

  expect(response.status).toEqual(201);

  const token = response.body.token;
  expect(token).toBeTruthy();

  response = await request(app).get('/auth/me');

  expect(response.status).toEqual(401);

  response = await request(app)
    .get('/auth/me')
    .set('Authorization', `Bearer ${token}`);

  expect(response.body).toEqual({ id: 1, email: 'test@example.com' });
});

test('auth refresh', async () => {
  const { app } = await createServer();

  await request(app).post('/users').send({
    email: 'test@example.com',
    password: '12345678',
  });

  let response = await request(app).post('/auth/login').send({
    email: 'test@example.com',
    password: '12345678',
  });

  expect(response.status).toEqual(201);

  const token = response.body.token;
  expect(token).toBeTruthy();

  response = await request(app).get('/auth/token/refresh');

  expect(response.status).toEqual(401);

  await delay(1000);

  response = await request(app)
    .get('/auth/token/refresh')
    .set('Authorization', `Bearer ${token}`);

  expect(response.body.token).toBeTruthy();
  expect(response.body.token).not.toEqual(token);
});

test('auth reset', async () => {
  const { app } = await createServer();

  const response = await request(app).post('/auth/reset').send({
    email: 'invalid@example.com',
  });

  expect(response.status).toEqual(202);
});

test('auth verify-email-request', async () => {
  const { app } = await createServer();

  await request(app).post('/users').send({
    email: 'test@example.com',
    password: '12345678',
  });

  let response = await request(app).post('/auth/login').send({
    email: 'test@example.com',
    password: '12345678',
  });

  response = await request(app).post('/auth/verify-email-request').send({
    email: 'test@example.com',
  });

  expect(response.status).toEqual(202);

  response = await request(app).post('/auth/verify-email-request').send({
    email: 'invalid@example.com',
  });

  expect(response.status).toEqual(404);
});

test('docs', async () => {
  const { app } = await createServer();

  const response = await request(app).get('/docs').send();

  expect(response.status).toEqual(200);
  expect(response.body).toMatchInlineSnapshot(`
    {
      "routes": [
        {
          "method": "get",
          "path": "/auth/me",
          "pathParams": [],
        },
        {
          "method": "get",
          "path": "/auth/logout",
          "pathParams": [],
        },
        {
          "method": "get",
          "path": "/auth/reset/:token",
          "pathParams": [
            {
              "in": "path",
              "name": "token",
              "required": true,
            },
          ],
        },
        {
          "method": "get",
          "path": "/auth/token/refresh",
          "pathParams": [],
        },
        {
          "method": "post",
          "path": "/auth/login",
          "pathParams": [],
        },
        {
          "method": "post",
          "path": "/auth/change-password",
          "pathParams": [],
        },
        {
          "method": "post",
          "path": "/auth/verify-email-request",
          "pathParams": [],
        },
        {
          "method": "post",
          "path": "/auth/verify-email",
          "pathParams": [],
        },
        {
          "method": "post",
          "path": "/auth/reset",
          "pathParams": [],
        },
        {
          "method": "get",
          "path": "/",
          "pathParams": [],
        },
        {
          "method": "post",
          "path": "/users",
          "pathParams": [],
        },
        {
          "method": "post",
          "path": "/posts",
          "pathParams": [],
        },
        {
          "method": "get",
          "path": "/paginated",
          "pathParams": [],
        },
        {
          "method": "get",
          "path": "/params/:limit",
          "pathParams": [
            {
              "in": "path",
              "name": "limit",
              "required": true,
            },
          ],
        },
        {
          "method": "get",
          "path": "/return-status-code",
          "pathParams": [],
        },
        {
          "method": "get",
          "path": "/auth-header",
          "pathParams": [],
        },
        {
          "method": "get",
          "path": "/text-plain",
          "pathParams": [],
        },
        {
          "method": "post",
          "path": "/email",
          "pathParams": [],
        },
        {
          "method": "get",
          "path": "/health",
          "pathParams": [],
        },
      ],
      "version": 1,
    }
  `);
});

test('GET /analytics.js', async () => {
  const { app } = await createServer();

  const response = await request(app).get('/analytics.js').send();

  expect(response.status).toEqual(200);
  expect(response.text).toEqual('// no-op analytics proxy');
});

test('GET /text-plain', async () => {
  const { app } = await createServer();

  const response = await request(app).get('/text-plain').send();

  expect(response.status).toEqual(200);
  expect(response.headers['content-type']).toEqual('text/plain; charset=utf-8');
  expect(response.headers['x-foo']).toEqual('bar');
  expect(response.text).toEqual('Hello World');
});

test('GET /health', async () => {
  const { app } = await createServer();

  const response = await request(app).get('/health').send();

  expect(response.status).toEqual(200);
});
