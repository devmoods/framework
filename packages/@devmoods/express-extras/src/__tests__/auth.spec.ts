import { DoesNotExistError } from '@devmoods/postgres';
import express from 'express';

import {
  EmailAndPasswordAuthProvider,
  RedisTokenStorage,
  checkIfPasswordsMatch,
  createAuth,
  createAccessToken,
  decodeAccessToken,
  extractAccessTokenFromRequest,
  hashPassword,
} from '../auth.js';
import { BadRequest, errorHandler } from '../errors.js';
import { after, before, route } from '../middleware.js';
import { createRedis } from '../redis.js';
import { createTestClient } from '../vitest/index.js';

test('app with auth', { timeout: 10000 }, async () => {
  const onPasswordResetRequest = vi.fn();
  const onPasswordChanged = vi.fn();
  const onEmailVerificationRequest = vi.fn();
  const onEmailVerified = vi.fn();

  const app = express();
  const redis = createRedis();
  await redis.connect();

  interface User {
    id: string;
    email: string;
    password: string;
    permissions: string[];
    isSuperuser: boolean;
  }

  const users = new Map<string, User>();
  for (let i = 0; i < 5; i++) {
    const email = `u${i}@example.com`;
    users.set(email, {
      id: `${i}`,
      email,
      password: await hashPassword('123456'),
      permissions: ['test'],
      isSuperuser: i === 0,
    });
  }

  async function getUserByEmail(email: string) {
    const user = users.get(email);
    if (user == null) {
      throw new DoesNotExistError(`User with email ${email} not found`);
    }
    return user;
  }

  async function getUserById(id: string) {
    for (const user of users.values()) {
      if (user.id === id) {
        return user;
      }
    }
    throw new DoesNotExistError(`User with id ${id} not found`);
  }

  const filterUser = (user: User) => {
    const { password, ...rest } = user;
    return rest;
  };

  const auth = createAuth<User>({
    getUserById,
    tokenStorage: new RedisTokenStorage(redis, `test-${Date.now()}`),
    providers: [
      EmailAndPasswordAuthProvider({
        async login(email, verifyPassword) {
          const user = await getUserByEmail(email);
          await verifyPassword(user.password);
          return user;
        },
        onPasswordResetRequest,
        onPasswordChanged,
        onEmailVerificationRequest,
        onEmailVerified,
      }),
    ],
    filterUser,
  });

  app.use(before({ cookies: true, auth }));
  app.use('/auth', auth.createRouter());
  app.use(
    '/test',
    auth.middleware(false),
    route(() => {
      const user = auth.useCurrentUser();
      return { loggedIn: user != null };
    }),
  );

  app.use(
    '/test-2',
    auth.protect((user) => user.email === 'u1@example.com'),
    route(() => {
      const user = auth.useCurrentUser();
      return { loggedIn: user != null };
    }),
  );
  app.get(
    '/admin',
    auth.protect((user) => user.isSuperuser),
    route(() => {
      return { loggedIn: true };
    }),
  );
  app.use(after());
  app.use(errorHandler());

  const client = await createTestClient(app, {
    headers: {
      Accept: 'application/json',
    },
  });

  await expect(auth.createTemporaryToken({} as User)).rejects.toThrow();

  let response = await client.get('/auth/me');
  expect(response).toMatchResponse(401, expect.objectContaining({}));

  response = await client.post('/auth/login', {
    body: JSON.stringify({}),
  });
  expect(response).toMatchResponse(400, expect.any(Object));

  response = await client.post('/auth/verify-email-request', {
    body: JSON.stringify({
      email: 'u1@example.com',
    }),
  });
  expect(response).toMatchResponse(202, expect.objectContaining({}));

  expect(onEmailVerificationRequest).toHaveBeenCalledWith(
    users.get('u1@example.com'),
    expect.any(String),
  );

  const emailVerificationToken = onEmailVerificationRequest.mock.calls[0][1];

  response = await client.post('/auth/verify-email', {
    body: JSON.stringify({
      email: 'u2@example.com',
      token: emailVerificationToken,
    }),
  });

  expect(response).toMatchResponse(
    401,
    expect.objectContaining({ detail: 'Invalid token' }),
  );

  response = await client.post('/auth/verify-email', {
    body: JSON.stringify({
      email: 'u1@example.com',
      token: emailVerificationToken,
    }),
  });
  expect(response).toMatchResponse(200);

  // Try to re-use token, this should not be possible
  response = await client.post('/auth/verify-email', {
    body: JSON.stringify({
      email: 'u1@example.com',
      token: emailVerificationToken,
    }),
  });
  expect(response).toMatchResponse(
    401,
    expect.objectContaining({ detail: 'Invalid token' }),
  );

  expect(onEmailVerified).toHaveBeenCalledWith(users.get('u1@example.com'));

  response = await client.post('/auth/login', {
    body: JSON.stringify({
      email: 'invalid@example.com',
      password: '123456',
    }),
  });
  expect(response).toMatchResponse(
    401,
    expect.objectContaining({
      detail: 'User with email invalid@example.com not found',
    }),
  );

  let token: string = '';
  response = await client.post('/auth/login', {
    body: JSON.stringify({
      email: 'u1@example.com',
      password: '123456',
    }),
  });
  expect(response).toMatchResponse(
    201,
    expect.objectContaining({ token: expect.any(String) }),
  );
  token = (response.jsonData as any)?.token;

  const anotherClient = await createTestClient(app, {
    headers: {
      Accept: 'application/json',
    },
  });

  response = await anotherClient.get('/auth/token/refresh');

  expect(response).toMatchResponse(401, expect.objectContaining({}));

  response = await anotherClient.get('/auth/token/refresh', {
    headers: {
      Authorization: `Bearer ${token}`,
    },
  });

  expect(response).toMatchResponse(
    200,
    expect.objectContaining({
      token: expect.any(String),
      user: expect.objectContaining({
        id: '1',
        email: 'u1@example.com',
        permissions: ['test'],
      }),
    }),
  );

  response = await anotherClient.get('/auth/me', {
    headers: {
      Authorization: `Bearer ${token}`,
    },
  });

  expect(response).toMatchResponse(
    200,
    expect.objectContaining({
      id: '1',
      email: 'u1@example.com',
      permissions: ['test'],
    }),
  );

  response = await anotherClient.get('/admin', {
    headers: {
      Accept: 'application/json',
      Authorization: `Bearer ${token}`,
    },
  });

  expect(response).toMatchResponse(
    403,
    expect.objectContaining({
      detail: 'Permission denied',
    }),
  );

  response = await anotherClient.get('/auth/me', {
    headers: {
      Authorization: `${token}`,
    },
  });

  expect(response).toMatchResponse(
    200,
    expect.objectContaining({
      id: '1',
      email: 'u1@example.com',
      permissions: ['test'],
    }),
  );

  response = await anotherClient.get('/auth/me', {
    headers: {
      Accept: 'application/json',
      Authorization: `ILLEGAL ${token}`,
    },
  });

  expect(response).toMatchResponse(401, expect.objectContaining({}));

  response = await anotherClient.get('/auth/me', {
    headers: {
      Accept: 'application/json',
      Cookie: `access_token=${token}`,
    },
  });

  expect(response).toMatchResponse(
    200,
    expect.objectContaining({
      id: '1',
      email: 'u1@example.com',
      permissions: ['test'],
    }),
  );

  response = await anotherClient.get('/test', {
    headers: {
      Accept: 'application/json',
      Authorization: `Bearer ${token}`,
    },
  });

  expect(response).toMatchResponse(
    200,
    expect.objectContaining({ loggedIn: true }),
  );

  response = await anotherClient.get('/test', {
    headers: {
      Accept: 'application/json',
      Authorization: `Bearer very invalid token`,
    },
  });

  expect(response).toMatchResponse(
    200,
    expect.objectContaining({ loggedIn: false }),
  );

  response = await anotherClient.get('/test-2', {
    headers: {
      Accept: 'application/json',
      Authorization: `Bearer ${token}`,
    },
  });

  expect(response).toMatchResponse(
    200,
    expect.objectContaining({ loggedIn: true }),
  );

  response = await anotherClient.post('/auth/reset', {
    body: JSON.stringify({ email: 'invalid@example.com' }),
    headers: {
      Accept: 'application/json',
    },
  });

  expect(response).toMatchResponse(202, expect.objectContaining({}));

  response = await anotherClient.post('/auth/reset', {
    body: JSON.stringify({ email: 'invalid@example.com' }),
    headers: {
      Accept: 'application/json',
    },
  });

  expect(response).toMatchResponse(202, expect.objectContaining({}));

  response = await anotherClient.post('/auth/reset', {
    body: JSON.stringify({ email: 'invalid@example.com' }),
    headers: {
      Accept: 'application/json',
    },
  });

  expect(response).toMatchResponse(202, expect.objectContaining({}));

  response = await anotherClient.post('/auth/reset', {
    body: JSON.stringify({ email: 'invalid@example.com' }),
    headers: {
      Accept: 'application/json',
    },
  });

  expect(response).toMatchResponse(202, expect.objectContaining({}));

  response = await anotherClient.post('/auth/reset', {
    body: JSON.stringify({ email: 'invalid@example.com' }),
    headers: {
      Accept: 'application/json',
    },
  });

  expect(response).toMatchResponse(202, expect.objectContaining({}));

  response = await anotherClient.post('/auth/reset', {
    body: JSON.stringify({ email: 'u1@example.com' }),
    headers: {
      Accept: 'application/json',
    },
  });

  expect(response).toMatchResponse(202, expect.objectContaining({}));

  expect(onPasswordResetRequest).toHaveBeenCalledWith(
    users.get('u1@example.com'),
    expect.any(String),
  );

  const passwordResetToken = onPasswordResetRequest.mock.calls[0][1];
  expect(passwordResetToken).toEqual(expect.any(String));

  response = await anotherClient.get(
    '/auth/reset/b1e5aef252116c3696f16239be12ef5c81753ebce602b4c1c60711d2d62c60771231',
    {
      headers: {
        Accept: 'application/json',
      },
    },
  );

  expect(response).toMatchResponse(404, expect.objectContaining({}));

  response = await anotherClient.get(`/auth/reset/${passwordResetToken}`, {
    headers: {
      Accept: 'application/json',
    },
  });

  expect(response).toMatchResponse(200, expect.objectContaining({}));

  response = await anotherClient.post('/auth/change-password', {
    body: JSON.stringify({
      password: '87654321',
      token: passwordResetToken,
    }),
    headers: {
      Accept: 'application/json',
    },
  });

  expect(response).toMatchResponse(200, expect.objectContaining({}));

  expect(onPasswordChanged).toHaveBeenCalledWith(
    users.get('u1@example.com'),
    expect.any(String),
    {
      ip: expect.any(String),
      userAgent: expect.any(String),
    },
  );

  response = await anotherClient.post('/auth/change-password', {
    body: JSON.stringify({
      password: '87654321',
      token: passwordResetToken,
    }),
    headers: {
      Accept: 'application/json',
    },
  });

  expect(response).toMatchResponse(
    401,
    expect.objectContaining({ detail: 'Invalid token' }),
  );

  response = await anotherClient.get('/auth/logout', {
    headers: {
      Accept: 'application/json',
      Authorization: `Bearer ${token}`,
    },
  });

  expect(response).toMatchResponse(302, expect.objectContaining({}));
  expect(response.headers.get('set-cookie')?.[0]).toEqual(expect.any(String));

  response = await anotherClient.get('/auth/logout');

  expect(response).toMatchResponse(302, expect.objectContaining({}));

  response = await anotherClient.get('/auth/me', {
    headers: {
      Accept: 'application/json',
      Authorization: `Bearer ${token}`,
    },
  });

  expect(response).toMatchResponse(401, expect.objectContaining({}));
});

test('createAccessToken()', async () => {
  vi.useFakeTimers();
  const first = createAccessToken({});
  vi.advanceTimersByTime(1000);
  const second = createAccessToken({});

  expect(first).not.toEqual(second);
  vi.useRealTimers();
});

test('decodeAccessToken()', () => {
  const { token } = createAccessToken({ foo: 'bar' });
  expect(decodeAccessToken(token)).toEqual({
    exp: expect.any(Number),
    foo: 'bar',
    iat: expect.any(Number),
    v: '1',
  });
});

test('decodeAccessToken() wrong secret', () => {
  const { token } = createAccessToken({ foo: 'bar' }, '1', 'f00');
  expect(() => decodeAccessToken(token, 'b4r')).toThrow(
    'Failed to decode auth token: invalid signature',
  );
});

test('checkIfPasswordsMatch()', async () => {
  const bcryptHash = await hashPassword('123456', false);
  expect(bcryptHash.startsWith('$2')).toEqual(true);

  await expect(checkIfPasswordsMatch(bcryptHash, '12345')).rejects.toThrow(
    'Passwords do not match',
  );

  await expect(checkIfPasswordsMatch('', '12345')).rejects.toThrow(
    'User has no defined password',
  );

  await expect(checkIfPasswordsMatch(bcryptHash, '123456')).resolves.toMatch(
    /^\$argon2id\$(.+)/,
  );

  const argon2idHash = await checkIfPasswordsMatch(bcryptHash, '123456');
  await expect(checkIfPasswordsMatch(argon2idHash, '12345')).rejects.toThrow(
    'Passwords do not match',
  );
});

test('extractAccessTokenFromRequest()', async () => {
  const app = express();
  app.get(
    '/auth-header',
    route(async (req) => {
      try {
        return [
          200,
          {
            token: extractAccessTokenFromRequest(req),
          },
        ];
      } catch (error: any) {
        throw BadRequest(`invalid token: ${error.message}`);
      }
    }),
  );

  const client = await createTestClient(app);

  let response = await client.get('/auth-header');

  expect(response).toMatchResponse(200, { token: null });

  response = await client.get('/auth-header', {
    headers: {
      Authorization: 'RandomToken',
    },
  });

  expect(response).toMatchResponse(200, { token: 'RandomToken' });

  response = await client.get('/auth-header', {
    headers: {
      Authorization: 'Bearer RandomToken',
    },
  });

  expect(response).toMatchResponse(200, { token: 'RandomToken' });

  response = await client.get('/auth-header', {
    headers: {
      Authorization: 'Invalid RandomToken',
    },
  });

  expect(response).toMatchResponse(400);
});
