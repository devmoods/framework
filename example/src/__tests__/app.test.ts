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
  const response = await request(app).get('/api/posts');

  expect(response.body).toHaveLength(0);
});

test('validate body', async () => {
  const { app } = await createServer();

  const agent = request.agent(app);

  let response = await agent.get('/csrf');
  const csrfToken = response.body.token;

  response = await agent
    .post('/api/posts')
    .set('X-CSRF-Token', csrfToken)
    .send({
      title: 'Hello World',
      content: 'This is great',
    });

  expect(response.status).toEqual(201);

  response = await agent.post('/api/posts').send({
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

  const agent = request.agent(app);

  let response = await agent.get('/csrf');
  const csrfToken = response.body.token;

  response = await agent
    .post('/api/posts')
    .set('X-CSRF-Token', csrfToken)
    .send({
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

  const agent = request.agent(app);

  let response = await agent.get('/csrf');
  const csrfToken = response.body.token;
  expect(csrfToken).toBeTruthy();

  await agent.post('/api/users').set('X-CSRF-Token', csrfToken).send({
    email: 'test@example.com',
    password: '12345678',
  });

  response = await agent
    .post('/auth/login')
    .set('X-CSRF-Token', csrfToken)
    .send({
      email: 'test@example.com',
      password: '12345678',
    });

  expect(response.status).toEqual(201);

  const token = response.body.token;
  expect(token).toBeTruthy();

  // Same cookie
  response = await agent.get('/auth/me');
  expect(response.status).toEqual(200);

  // No cookie
  response = await request(app).get('/auth/me');
  expect(response.status).toEqual(302);

  response = await agent
    .get('/auth/me')
    .set('Authorization', `Bearer ${token}`);

  expect(response.body).toEqual({
    id: '2',
    email: 'test@example.com',
  });
});

test('auth refresh', async () => {
  const { app } = await createServer();

  const agent = request.agent(app);

  let response = await agent.get('/csrf');
  const csrfToken = response.body.token;
  expect(csrfToken).toBeTruthy();

  await agent.post('/api/users').set('X-CSRF-Token', csrfToken).send({
    email: 'test@example.com',
    password: '12345678',
  });

  response = await agent
    .post('/auth/login')
    .set('X-CSRF-Token', csrfToken)
    .send({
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

  const agent = request.agent(app);

  let response = await agent.get('/csrf');
  const csrfToken = response.body.token;
  expect(csrfToken).toBeTruthy();

  response = await agent
    .post('/auth/reset')
    .set('X-CSRF-Token', csrfToken)
    .send({
      email: 'invalid@example.com',
    });

  expect(response.status).toEqual(202);
});

test('auth verify-email-request', async () => {
  const { app } = await createServer();

  const agent = request.agent(app);

  let response = await agent.get('/csrf');
  const csrfToken = response.body.token;
  expect(csrfToken).toBeTruthy();

  await agent.post('/api/users').set('X-CSRF-Token', csrfToken).send({
    email: 'test@example.com',
    password: '12345678',
  });

  response = await agent
    .post('/auth/login')
    .set('X-CSRF-Token', csrfToken)
    .send({
      email: 'test@example.com',
      password: '12345678',
    });

  response = await agent
    .post('/auth/verify-email-request')
    .set('X-CSRF-Token', csrfToken)
    .send({
      email: 'test@example.com',
    });

  expect(response.status).toEqual(202);

  response = await agent
    .post('/auth/verify-email-request')
    .set('X-CSRF-Token', csrfToken)
    .send({
      email: 'invalid@example.com',
    });

  expect(response.status).toEqual(404);
});

test('docs', async () => {
  const { app } = await createServer();

  const response = await request(app).get('/docs').send();

  expect(response.status).toEqual(200);
  expect(response.body).toMatchSnapshot();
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

test('POST /api/internal', async () => {
  const { app } = await createServer();
  const agent = request.agent(app);
  const response = await agent.post('/api/internal').send();
  expect(response.status).toEqual(200);
});
