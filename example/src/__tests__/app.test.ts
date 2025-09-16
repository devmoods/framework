import { randomUUID } from 'node:crypto';

import { createTransactionWrapper } from '@devmoods/express-extras/vitest';
import { delay } from '@devmoods/fetch';
import request from 'supertest';

import { createServer } from '../api/index.js';
import { postgres } from '../api/setup.js';

const wrapTransaction = createTransactionWrapper(postgres);

test(
  'POST /api/v1/reviews',
  wrapTransaction(async () => {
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

    expect(response).toMatchResponse(201, {
      id: expect.any(String),
      title: 'Hello World',
      content: 'This is great',
    });

    response = await agent.post('/api/v1/reviews').send({
      title: 'Hello World',
    });

    expect(response).toMatchResponse(400, {
      detail: 'Invalid Params',
      reason: {
        body: {
          content: ['content must be a string (was missing)'],
        },
      },
      status: 400,
      title: 'Bad Request',
      type: '/api/problems/bad-request',
    });
  }),
);

test(
  'GET /api/v1/auth/me',
  wrapTransaction(async () => {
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

    expect(response).toMatchResponse(
      201,
      expect.objectContaining({
        email: `${username}@example.com`,
      }),
    );

    response = await agent
      .post('/api/v1/auth/login')
      .set('X-CSRF-Token', csrfToken)
      .send({
        email: `${username}@example.com`,
        password: '12345678',
      });

    expect(response).toMatchResponse(201, {
      token: expect.any(String),
    });

    const token = response.body.token;

    // Same cookie
    response = await agent.get('/api/v1/auth/me');
    expect(response).toMatchResponse(200, expect.any(Object));

    // No cookie
    response = await request(app).get('/api/v1/auth/me');
    expect(response).toMatchResponse(302, expect.any(Object));

    response = await agent
      .get('/api/v1/auth/me')
      .set('Authorization', `Bearer ${token}`);

    expect(response).toMatchResponse(200, {
      id: expect.any(String),
      email: `${username}@example.com`,
      isEmailVerified: false,
      isSuperuser: false,
      name: username,
      subscriptionPlan: null,
    });
  }),
);

test(
  'GET /api/v1/auth/token/refresh',
  wrapTransaction(async () => {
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

    expect(response).toMatchResponse(
      201,
      expect.objectContaining({
        email: `${username}@example.com`,
      }),
    );

    response = await agent
      .post('/api/v1/auth/login')
      .set('X-CSRF-Token', csrfToken)
      .send({
        email: `${username}@example.com`,
        password: '12345678',
      });

    expect(response).toMatchResponse(201, {
      token: expect.any(String),
    });

    const token = response.body.token;
    expect(token).toBeTruthy();

    response = await request(app).get('/api/v1/auth/token/refresh');

    expect(response.status).toEqual(401);

    await delay(1000);

    response = await request(app)
      .get('/api/v1/auth/token/refresh')
      .set('Authorization', `Bearer ${token}`);

    expect(response).toMatchResponse(200, {
      token: expect.any(String),
      user: expect.any(Object),
    });
    expect(response.body.token).not.toEqual(token);
  }),
);

test(
  'POST /api/v1/auth/reset',
  wrapTransaction(async () => {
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
  }),
);

test(
  'POST /api/v1/auth/verify-email-request',
  wrapTransaction(async () => {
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

    expect(response).toMatchResponse(
      201,
      expect.objectContaining({
        email: `${username}@example.com`,
      }),
    );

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

    expect(response).toMatchResponse(202, {});

    response = await agent
      .post('/api/v1/auth/verify-email-request')
      .set('X-CSRF-Token', csrfToken)
      .send({
        email: 'invalid@example.com',
      });

    expect(response).toMatchResponse(404, expect.any(Object));
  }),
);

test('GET /docs', async () => {
  const { app } = await createServer();

  const response = await request(app).get('/api/v1/docs').send();

  expect(response).toMatchResponse(200, expect.any(Object));
});

test('GET /analytics.js', async () => {
  const { app } = await createServer();

  const response = await request(app).get('/analytics.js').send();

  expect(response.status).toEqual(200);
  expect(response.text).toEqual('// no-op analytics proxy');
});

test.each(['ready', 'live'])('GET /health/%s', async (type) => {
  const { app } = await createServer();

  const response = await request(app).get(`/health/${type}`).send();

  expect(response).toMatchResponse(200, {
    status: 'ok',
    timestamp: expect.any(String),
    type,
  });
});

test(
  'GET /api/v1/reviews',
  wrapTransaction(async () => {
    const { app } = await createServer();

    const response = await request(app).get('/api/v1/reviews');

    expect(response).toMatchResponse(200, []);
  }),
);
