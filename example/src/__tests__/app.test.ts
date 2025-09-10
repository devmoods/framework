import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';

import { delay } from '@devmoods/fetch';
import request from 'supertest';

import { createServer } from '../api/index.js';
import { postgres, redis } from '../api/setup.js';

beforeAll(async () => {
  await postgres.clear(true);
  await redis.connect();
  execFileSync('pnpm', ['run', 'manage', 'migrate', 'up']);
});

afterAll(async () => {
  await redis.close();
});

test('GET /api/v1/reviews', async () => {
  const { app } = await createServer();
  const response = await request(app).get('/api/v1/reviews');

  expect(response.body).toHaveLength(0);
});

test('POST /api/v1/reviews', async () => {
  const { app } = await createServer();

  const agent = request.agent(app);

  let response = await agent.get('/csrf');
  const csrfToken = response.body.token;

  response = await agent
    .post('/api/v1/reviews')
    .set('X-CSRF-Token', csrfToken)
    .send({
      title: 'Hello World',
      content: 'This is great',
    });

  expect(response.status).toEqual(201);

  response = await agent.post('/api/v1/reviews').send({
    title: 'Hello World',
  });

  expect(response.status).toEqual(400);
  expect(response.body).toMatchInlineSnapshot(`
    {
      "detail": "Invalid Params",
      "reason": {
        "body": {
          "content": [
            "content must be a string (was missing)",
          ],
        },
      },
      "status": 400,
      "title": "Bad Request",
      "type": "/api/problems/bad-request",
    }
  `);
});

test('POST /api/v1/reviews', async () => {
  const { app } = await createServer();

  const agent = request.agent(app);

  let response = await agent.get('/csrf');
  const csrfToken = response.body.token;

  response = await agent
    .post('/api/v1/reviews')
    .set('X-CSRF-Token', csrfToken)
    .send({
      title: 'Hello World',
      content: 'This is great',
    });

  expect(response.status).toEqual(201);
});

test('GET /api/v1/auth/me', async () => {
  const { app } = await createServer();

  const agent = request.agent(app);

  let response = await agent.get('/csrf');
  const csrfToken = response.body.token;
  expect(csrfToken).toBeTruthy();

  const username = randomUUID();

  response = await agent
    .post('/api/v1/users')
    .set('X-CSRF-Token', csrfToken)
    .send({
      email: `${username}@example.com`,
      name: username,
      password: '12345678',
    });

  expect(response.status).toEqual(201);

  response = await agent
    .post('/api/v1/auth/login')
    .set('X-CSRF-Token', csrfToken)
    .send({
      email: `${username}@example.com`,
      password: '12345678',
    });

  expect(response.status).toEqual(201);

  const token = response.body.token;
  expect(token).toBeTruthy();

  // Same cookie
  response = await agent.get('/api/v1/auth/me');
  expect(response.status).toEqual(200);

  // No cookie
  response = await request(app).get('/api/v1/auth/me');
  expect(response.status).toEqual(302);

  response = await agent
    .get('/api/v1/auth/me')
    .set('Authorization', `Bearer ${token}`);

  expect(response.body).toEqual({
    id: expect.any(String),
    email: `${username}@example.com`,
    isEmailVerified: false,
    isSuperuser: false,
    name: username,
    subscriptionPlan: null,
  });
});

test('GET /api/v1/auth/token/refresh', async () => {
  const { app } = await createServer();

  const agent = request.agent(app);

  let response = await agent.get('/csrf');
  const csrfToken = response.body.token;
  expect(csrfToken).toBeTruthy();

  const username = randomUUID();

  response = await agent
    .post('/api/v1/users')
    .set('X-CSRF-Token', csrfToken)
    .send({
      email: `${username}@example.com`,
      name: username,
      password: '12345678',
    });

  expect(response.status).toEqual(201);

  response = await agent
    .post('/api/v1/auth/login')
    .set('X-CSRF-Token', csrfToken)
    .send({
      email: `${username}@example.com`,
      password: '12345678',
    });

  expect(response.status).toEqual(201);

  const token = response.body.token;
  expect(token).toBeTruthy();

  response = await request(app).get('/api/v1/auth/token/refresh');

  expect(response.status).toEqual(401);

  await delay(1000);

  response = await request(app)
    .get('/api/v1/auth/token/refresh')
    .set('Authorization', `Bearer ${token}`);

  expect(response.body.token).toBeTruthy();
  expect(response.body.token).not.toEqual(token);
});

test('POST /api/v1/auth/reset', async () => {
  const { app } = await createServer();

  const agent = request.agent(app);

  let response = await agent.get('/csrf');
  const csrfToken = response.body.token;
  expect(csrfToken).toBeTruthy();

  response = await agent
    .post('/api/v1/auth/reset')
    .set('X-CSRF-Token', csrfToken)
    .send({
      email: 'invalid@example.com',
    });

  expect(response.status).toEqual(202);
});

test('POST /api/v1/auth/verify-email-request', async () => {
  const { app } = await createServer();

  const agent = request.agent(app);

  let response = await agent.get('/csrf');
  const csrfToken = response.body.token;
  expect(csrfToken).toBeTruthy();

  const username = randomUUID();

  response = await agent
    .post('/api/v1/users')
    .set('X-CSRF-Token', csrfToken)
    .send({
      email: `${username}@example.com`,
      name: username,
      password: '12345678',
    });

  expect(response.status).toEqual(201);

  response = await agent
    .post('/api/v1/auth/login')
    .set('X-CSRF-Token', csrfToken)
    .send({
      email: `${username}@example.com`,
      password: '12345678',
    });

  response = await agent
    .post('/api/v1/auth/verify-email-request')
    .set('X-CSRF-Token', csrfToken)
    .send({
      email: `${username}@example.com`,
    });

  expect(response.status).toEqual(202);

  response = await agent
    .post('/api/v1/auth/verify-email-request')
    .set('X-CSRF-Token', csrfToken)
    .send({
      email: 'invalid@example.com',
    });

  expect(response.status).toEqual(404);
});

test('GET /docs', async () => {
  const { app } = await createServer();

  const response = await request(app).get('/api/v1/docs').send();

  expect(response.status).toEqual(200);
});

test('GET /analytics.js', async () => {
  const { app } = await createServer();

  const response = await request(app).get('/analytics.js').send();

  expect(response.status).toEqual(200);
  expect(response.text).toEqual('// no-op analytics proxy');
});

test('GET /health', async () => {
  const { app } = await createServer();

  const response = await request(app).get('/health').send();

  expect(response.status).toEqual(200);
});
