import { randomUUID } from 'node:crypto';

import { createTestClient } from '@devmoods/express-extras/vitest';
import { delay } from '@devmoods/fetch';
import { testIsolation } from '@devmoods/postgres/vitest';

import { createServer } from '../api/index.js';
import { postgres } from '../api/setup.js';

const isolate = testIsolation(postgres);

test(
  'GET /api/v1/auth/me',
  isolate.transaction(async () => {
    const { app } = await createServer();
    const client = await createTestClient(app);
    const anotherClient = await createTestClient(app);

    let response = await client.get('/csrf');
    const csrfToken = (response.jsonData as any)?.token;
    expect(csrfToken).toBeTruthy();

    const username = randomUUID();

    response = await client.post('/api/v1/users', {
      headers: {
        'X-CSRF-Token': csrfToken,
      },
      body: JSON.stringify({
        email: `${username}@example.com`,
        name: username,
        password: '12345678',
      }),
    });

    expect(response).toMatchResponse(
      201,
      expect.objectContaining({
        email: `${username}@example.com`,
      }),
    );

    response = await client.post('/api/v1/auth/login', {
      headers: {
        'X-CSRF-Token': csrfToken,
      },
      body: JSON.stringify({
        email: `${username}@example.com`,
        password: '12345678',
      }),
    });

    expect(response).toMatchResponse(201, {
      token: expect.any(String),
    });

    const token = (response.jsonData as any)?.token;

    // Same cookie
    response = await client.get('/api/v1/auth/me');
    expect(response).toMatchResponse(200, expect.any(Object));

    // No cookie
    response = await anotherClient.get('/api/v1/auth/me');
    expect(response).toMatchResponse(401, expect.any(Object));

    response = await client.get('/api/v1/auth/me', {
      headers: {
        Authorization: `Bearer ${token}`,
      },
    });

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
  isolate.transaction(async () => {
    const { app } = await createServer();
    const client = await createTestClient(app);
    const anotherClient = await createTestClient(app);

    let response = await client.get('/csrf');
    const csrfToken = (response.jsonData as any).token;
    expect(csrfToken).toBeTruthy();

    const username = randomUUID();

    response = await client.post('/api/v1/users', {
      headers: {
        'X-CSRF-Token': csrfToken,
      },
      body: JSON.stringify({
        email: `${username}@example.com`,
        name: username,
        password: '12345678',
      }),
    });

    expect(response).toMatchResponse(
      201,
      expect.objectContaining({
        email: `${username}@example.com`,
      }),
    );

    response = await client.post('/api/v1/auth/login', {
      headers: {
        'X-CSRF-Token': csrfToken,
      },
      body: JSON.stringify({
        email: `${username}@example.com`,
        password: '12345678',
      }),
    });

    expect(response).toMatchResponse(201, {
      token: expect.any(String),
    });

    const token = (response.jsonData as any).token;
    expect(token).toBeTruthy();

    response = await anotherClient.get('/api/v1/auth/token/refresh');

    expect(response).toMatchResponse(401, expect.any(Object));

    await delay(1000);

    response = await client.get('/api/v1/auth/token/refresh', {
      headers: {
        Authorization: `Bearer ${token}`,
      },
    });

    expect(response).toMatchResponse(200, {
      token: expect.any(String),
      user: expect.any(Object),
    });
    expect((response.jsonData as any).token).not.toEqual(token);
  }),
);

test(
  'POST /api/v1/auth/reset',
  isolate.transaction(async () => {
    const { app } = await createServer();
    const client = await createTestClient(app);

    let response = await client.get('/csrf');
    const csrfToken = (response.jsonData as any).token;
    expect(csrfToken).toBeTruthy();

    response = await client.post('/api/v1/auth/reset', {
      headers: {
        'X-CSRF-Token': csrfToken,
      },
      body: JSON.stringify({
        email: 'invalid@example.com',
      }),
    });

    expect(response.status).toEqual(202);
  }),
);

test(
  'POST /api/v1/auth/verify-email-request',
  isolate.transaction(async () => {
    const { app } = await createServer();

    const client = await createTestClient(app);

    let response = await client.get('/csrf');
    const csrfToken = (response.jsonData as any).token;
    expect(csrfToken).toBeTruthy();

    const username = randomUUID();

    response = await client.post('/api/v1/users', {
      headers: {
        'X-CSRF-Token': csrfToken,
      },
      body: JSON.stringify({
        email: `${username}@example.com`,
        name: username,
        password: '12345678',
      }),
    });

    expect(response).toMatchResponse(
      201,
      expect.objectContaining({
        email: `${username}@example.com`,
      }),
    );

    response = await client.post('/api/v1/auth/login', {
      headers: {
        'X-CSRF-Token': csrfToken,
      },
      body: JSON.stringify({
        email: `${username}@example.com`,
        password: '12345678',
      }),
    });

    response = await client.post('/api/v1/auth/verify-email-request', {
      headers: {
        'X-CSRF-Token': csrfToken,
      },
      body: JSON.stringify({
        email: `${username}@example.com`,
      }),
    });

    expect(response).toMatchResponse(202);

    response = await client.post('/api/v1/auth/verify-email-request', {
      headers: {
        'X-CSRF-Token': csrfToken,
      },
      body: JSON.stringify({
        email: 'invalid@example.com',
      }),
    });

    expect(response).toMatchResponse(404, expect.any(Object));
  }),
);
