import { randomUUID } from 'node:crypto';

import { sql } from '@devmoods/express-extras';
import { createTestClient } from '@devmoods/express-extras/vitest';
import { testIsolation } from '@devmoods/postgres/vitest';

import { createApp, createTestUser } from './utils.js';

import { auth } from '../api/auth.js';
import { app } from '../api/index.js';
import { postgres } from '../api/setup.js';
import { getUserByEmail, getUserById, updateUser } from '../api/users.js';

const isolate = testIsolation(postgres);

test(
  'a session lookup leaves the last login details in Postgres',
  isolate.transaction(async () => {
    const user = await createTestUser();
    await updateUser(user.id, {
      last_login_at: new Date(),
      last_login_ip: '192.0.2.1',
      last_login_user_agent: 'Test browser',
      is_superuser: true,
      stripe_subscription: { status: 'past_due' },
    });
    const lookup = vi.spyOn(postgres, 'first');

    const current = await getUserById(user.id);
    const row = await lookup.mock.results[0]!.value;

    expect(current).toEqual({ ...user, isSuperuser: true, isMember: true });
    expect(row).not.toHaveProperty('last_login_at');
    expect(row).not.toHaveProperty('last_login_ip');
    expect(row).not.toHaveProperty('last_login_user_agent');
  }),
);

test(
  'a sign-up logs the new user in, like a login does',
  isolate.transaction(async () => {
    const visitor = await (await createApp()).visit();
    const email = `${randomUUID()}@example.com`;

    const response = await visitor.post('/api/v1/users', {
      name: 'Kari',
      email,
      password: 'password',
    });

    await expect(response).toMatchResponse(
      201,
      expect.objectContaining({ email }),
    );
    await expect(visitor.get('/api/v1/auth/me')).resolves.toMatchResponse(
      200,
      expect.objectContaining({ email }),
    );

    const user = await getUserByEmail(email);

    await expect(auth.listSessions(user.id)).resolves.toEqual([
      expect.objectContaining({ ip: expect.stringMatching(/./) }),
    ]);
    await expect(
      postgres.get(sql`
        SELECT last_login_at IS NOT NULL AS "hasLoggedIn",
          last_login_ip AS ip
        FROM users WHERE id = ${user.id}
      `),
    ).resolves.toEqual({
      hasLoggedIn: true,
      ip: expect.stringMatching(/./),
    });
  }),
);

test(
  'a user who was saved but not logged in can still log in',
  isolate.transaction(async () => {
    const visitor = await (await createApp()).visit();
    const credentials = {
      email: `${randomUUID()}@example.com`,
      password: 'password',
    };
    const createSession = vi
      .spyOn(auth, 'createSession')
      .mockRejectedValueOnce(new Error('Redis is down'));
    onTestFinished(() => createSession.mockRestore());

    await expect(
      visitor.post('/api/v1/users', { name: 'Kari', ...credentials }),
    ).resolves.toMatchResponse(500, expect.any(Object));
    await expect(visitor.get('/api/v1/auth/me')).resolves.toMatchResponse(
      401,
      expect.any(Object),
    );

    await expect(
      visitor.post('/api/v1/auth/login', credentials),
    ).resolves.toMatchResponse(201, expect.any(Object));
  }),
);

test(
  'a sign-up with a known email logs nobody in',
  isolate.transaction(async () => {
    const user = await createTestUser();
    const visitor = await (await createApp()).visit();

    await expect(
      visitor.post('/api/v1/users', {
        name: 'Somebody else',
        email: user.email,
        password: 'password',
      }),
    ).resolves.toMatchResponse(409, expect.any(Object));

    await expect(visitor.get('/api/v1/auth/me')).resolves.toMatchResponse(
      401,
      expect.any(Object),
    );
    await expect(auth.listSessions(user.id)).resolves.toEqual([]);
  }),
);

test(
  'GET /api/v1/auth/me',
  isolate.transaction(async () => {
    const client = await createTestClient(app);
    const anotherClient = await createTestClient(app);

    const csrfResponse = await client.get<{ token: string }>('/csrf');
    const csrfToken = csrfResponse.jsonData!.token;

    expect(csrfToken).toBeTruthy();

    const username = randomUUID();

    const postUsersResponse = await client.post('/api/v1/users', {
      headers: {
        'X-CSRF-Token': csrfToken,
      },
      body: JSON.stringify({
        email: `${username}@example.com`,
        name: username,
        password: '12345678',
      }),
    });

    await expect(postUsersResponse).toMatchResponse(
      201,
      expect.objectContaining({
        email: `${username}@example.com`,
      }),
    );

    const loginResponse = await client.post<{ token: string }>(
      '/api/v1/auth/login',
      {
        headers: {
          'X-CSRF-Token': csrfToken,
        },
        body: JSON.stringify({
          email: `${username}@example.com`,
          password: '12345678',
        }),
      },
    );

    await expect(loginResponse).toMatchResponse(201, {
      token: expect.any(String),
    });

    const token = loginResponse.jsonData!.token;

    // Same cookie
    const meResponse = await client.get('/api/v1/auth/me');

    await expect(meResponse).toMatchResponse(200, expect.any(Object));

    // No cookie
    const meResponseNoCookie = await anotherClient.get('/api/v1/auth/me');

    await expect(meResponseNoCookie).toMatchResponse(401, expect.any(Object));

    const meResponseWithToken = await client.get('/api/v1/auth/me', {
      headers: {
        Authorization: `Bearer ${token}`,
      },
    });

    await expect(meResponseWithToken).toMatchResponse(200, {
      id: expect.any(String),
      email: `${username}@example.com`,
      isEmailVerified: false,
      isSuperuser: false,
      name: username,
      isMember: false,
    });
  }),
);

test(
  'POST /api/v1/auth/token/refresh',
  isolate.transaction(async () => {
    const client = await createTestClient(app);
    const anotherClient = await createTestClient(app);

    const csrfResponse = await client.get<{ token: string }>('/csrf');
    const csrfToken = csrfResponse.jsonData!.token;

    expect(csrfToken).toBeTruthy();

    const username = randomUUID();

    const postUsersResponse = await client.post('/api/v1/users', {
      headers: {
        'X-CSRF-Token': csrfToken,
      },
      body: JSON.stringify({
        email: `${username}@example.com`,
        name: username,
        password: '12345678',
      }),
    });

    await expect(postUsersResponse).toMatchResponse(
      201,
      expect.objectContaining({
        email: `${username}@example.com`,
      }),
    );

    const loginResponse = await client.post<{ token: string }>(
      '/api/v1/auth/login',
      {
        headers: {
          'X-CSRF-Token': csrfToken,
        },
        body: JSON.stringify({
          email: `${username}@example.com`,
          password: '12345678',
        }),
      },
    );

    await expect(loginResponse).toMatchResponse(201, {
      token: expect.any(String),
    });

    const token = loginResponse.jsonData!.token;

    expect(token).toBeTruthy();

    const anotherCsrfResponse = await anotherClient.get<{ token: string }>(
      '/csrf',
    );
    const anotherCsrfToken = anotherCsrfResponse.jsonData!.token;

    const refreshResponse = await anotherClient.post(
      '/api/v1/auth/token/refresh',
      {
        headers: {
          'X-CSRF-Token': anotherCsrfToken,
        },
      },
    );

    await expect(refreshResponse).toMatchResponse(200, {
      token: null,
      user: null,
    });

    const refreshResponseWithToken = await client.post<{ token: string }>(
      '/api/v1/auth/token/refresh',
      {
        headers: {
          Authorization: `Bearer ${token}`,
          'X-CSRF-Token': csrfToken,
        },
      },
    );

    await expect(refreshResponseWithToken).toMatchResponse(200, {
      token: expect.any(String),
      user: expect.any(Object),
    });

    const refreshedToken = refreshResponseWithToken.jsonData!.token;

    expect(refreshedToken).not.toEqual(token);

    // The old token belongs to the same session, so it still works
    await expect(
      client.get('/api/v1/auth/me', {
        headers: {
          Authorization: `Bearer ${token}`,
        },
      }),
    ).resolves.toMatchResponse(200, expect.any(Object));

    await expect(
      client.get('/api/v1/auth/me', {
        headers: {
          Authorization: `Bearer ${refreshedToken}`,
        },
      }),
    ).resolves.toMatchResponse(200, expect.any(Object));
  }),
);

test(
  'POST /api/v1/auth/reset',
  isolate.transaction(async () => {
    const client = await createTestClient(app);

    const csrfResponse = await client.get<{ token: string }>('/csrf');
    const csrfToken = csrfResponse.jsonData!.token;

    expect(csrfToken).toBeTruthy();

    const resetResponse = await client.post('/api/v1/auth/reset', {
      headers: {
        'X-CSRF-Token': csrfToken,
      },
      body: JSON.stringify({
        email: `${randomUUID()}@example.com`,
      }),
    });

    await expect(resetResponse).toMatchResponse(202);
  }),
);

test(
  'auth normalizes email for signup, login and duplicate detection',
  isolate.transaction(async () => {
    const client = await createTestClient(app);

    const csrfResponse = await client.get<{ token: string }>('/csrf');
    const csrfToken = csrfResponse.jsonData!.token;

    expect(csrfToken).toBeTruthy();

    const username = randomUUID();
    const mixedCaseEmail = `  ${username.toUpperCase()}@Example.COM  `;
    const normalizedEmail = `${username}@example.com`;

    const signupResponse = await client.post('/api/v1/users', {
      headers: {
        'X-CSRF-Token': csrfToken,
      },
      body: JSON.stringify({
        email: mixedCaseEmail,
        name: username,
        password: '12345678',
      }),
    });

    await expect(signupResponse).toMatchResponse(
      201,
      expect.objectContaining({
        email: normalizedEmail,
      }),
    );

    const duplicateSignupResponse = await client.post('/api/v1/users', {
      headers: {
        'X-CSRF-Token': csrfToken,
      },
      body: JSON.stringify({
        email: normalizedEmail.toUpperCase(),
        name: username,
        password: '12345678',
      }),
    });

    await expect(duplicateSignupResponse).toMatchResponse(
      409,
      expect.any(Object),
    );

    const loginResponse = await client.post<{ token: string }>(
      '/api/v1/auth/login',
      {
        headers: {
          'X-CSRF-Token': csrfToken,
        },
        body: JSON.stringify({
          email: normalizedEmail.toUpperCase(),
          password: '12345678',
        }),
      },
    );

    await expect(loginResponse).toMatchResponse(201, {
      token: expect.any(String),
    });

    await expect(client.get('/api/v1/auth/me')).resolves.toMatchResponse(
      200,
      expect.objectContaining({
        email: normalizedEmail,
      }),
    );
  }),
);

test(
  'POST /api/v1/auth/verify-email-request',
  isolate.transaction(async () => {
    const client = await createTestClient(app);

    const csrfResponse = await client.get<{ token: string }>('/csrf');
    const csrfToken = csrfResponse.jsonData!.token;

    expect(csrfToken).toBeTruthy();

    const username = randomUUID();

    const postUsersResponse = await client.post('/api/v1/users', {
      headers: {
        'X-CSRF-Token': csrfToken,
      },
      body: JSON.stringify({
        email: `${username}@example.com`,
        name: username,
        password: '12345678',
      }),
    });

    await expect(postUsersResponse).toMatchResponse(
      201,
      expect.objectContaining({
        email: `${username}@example.com`,
      }),
    );

    const verifyEmailRequestResponse = await client.post(
      '/api/v1/auth/verify-email-request',
      {
        headers: {
          'X-CSRF-Token': csrfToken,
        },
        body: JSON.stringify({
          email: `${username}@example.com`,
        }),
      },
    );

    await expect(verifyEmailRequestResponse).toMatchResponse(202);

    const verifyEmailRequestResponseInvalid = await client.post(
      '/api/v1/auth/verify-email-request',
      {
        headers: {
          'X-CSRF-Token': csrfToken,
        },
        body: JSON.stringify({
          email: `${randomUUID()}@example.com`,
        }),
      },
    );

    await expect(verifyEmailRequestResponseInvalid).toMatchResponse(
      202,
      expect.any(Object),
    );
  }),
);
