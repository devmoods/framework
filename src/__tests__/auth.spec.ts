import { createFetch, HttpError, type RequestOptions } from '@devmoods/fetch';
import express from 'express';
import request from 'supertest';

import {
  EmailAndPasswordAuthProvider,
  RedisTokenStorage,
  checkIfPasswordsMatch,
  createAuth,
  createAuthToken,
  decodeAuthToken,
  extractAccessTokenFromRequest,
  hashPassword,
} from '../auth.js';
import { BadRequest, errorHandler } from '../errors.js';
import { createExpressServer } from '../listen.js';
import { after, before, route } from '../middleware.js';
import { DoesNotExistError } from '../postgres.js';
import { createRedis } from '../redis.js';

test(
  'app with auth',
  async () => {
    const onPasswordResetRequest = vi.fn();
    const onPasswordChanged = vi.fn();
    const onEmailVerificationRequest = vi.fn();
    const onEmailVerified = vi.fn();

    const app = express();
    const server = createExpressServer(app);
    const redis = createRedis();
    await redis.connect();

    interface User {
      id: string;
      email: string;
      password: string;
      permissions: string[];
    }

    const users = new Map<string, User>();
    for (let i = 0; i < 30; i++) {
      const email = `u${i}@example.com`;
      users.set(email, {
        id: `${i}`,
        email,
        password: await hashPassword('123456'),
        permissions: ['test'],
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
      async getUserByToken(accessToken) {
        return getUserByEmail(accessToken.email);
      },
      tokenStorage: new RedisTokenStorage(redis),
      providers: [
        EmailAndPasswordAuthProvider({
          async getUserById(id: string) {
            return getUserById(id);
          },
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

    app.use(before({ cookies: true }));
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
      auth.middleware({
        isAuthorized: (user) => user.email === 'u1@example.com',
      }),
      route(() => {
        const user = auth.useCurrentUser();
        return { loggedIn: user != null };
      }),
    );
    app.use(after());
    app.use(errorHandler());

    await server.start();

    await expect(auth.createTemporaryToken({} as User)).rejects.toThrow();

    const baseFetch = createFetch({
      getRootUrl: () => `http://localhost:${server.port}`,
      headers: {
        Accept: 'application/json',
      },
    });

    const fetch = <T>(url: string, options?: RequestOptions) => {
      return baseFetch<T>(url, options).then(
        (r) => [r.status, r.jsonData] as const,
        (e: any) => {
          if (e instanceof HttpError) {
            return [e.response.status, e.response.jsonData] as const;
            /* v8 ignore next 3 */
          }
          throw e;
        },
      );
    };

    await expect(fetch('/auth/me')).resolves.toEqual([
      401,
      expect.objectContaining({}),
    ]);

    await expect(fetch('/auth/login', { method: 'POST' })).resolves.toEqual([
      400,
      expect.objectContaining({}),
    ]);

    await expect(
      fetch('/auth/verify-email-request', {
        method: 'POST',
        headers: {
          'Content-type': 'application/json',
        },
        body: JSON.stringify({
          email: 'u1@example.com',
        }),
      }),
    ).resolves.toEqual([202, undefined]);

    expect(onEmailVerificationRequest).toHaveBeenCalledWith(
      users.get('u1@example.com'),
      expect.any(String),
    );

    const emailVerificationToken = onEmailVerificationRequest.mock.calls[0][1];

    await expect(
      fetch('/auth/verify-email', {
        method: 'POST',
        headers: {
          'Content-type': 'application/json',
        },
        body: JSON.stringify({
          email: 'u2@example.com',
          token: emailVerificationToken,
        }),
      }),
    ).resolves.toEqual([
      401,
      expect.objectContaining({
        detail: 'Invalid token',
      }),
    ]);

    await expect(
      fetch('/auth/verify-email', {
        method: 'POST',
        headers: {
          'Content-type': 'application/json',
        },
        body: JSON.stringify({
          email: 'u1@example.com',
          token: emailVerificationToken,
        }),
      }),
    ).resolves.toEqual([200, undefined]);

    await expect(
      fetch('/auth/verify-email', {
        method: 'POST',
        headers: {
          'Content-type': 'application/json',
        },
        body: JSON.stringify({
          email: 'u1@example.com',
          token: emailVerificationToken,
        }),
      }),
    ).resolves.toEqual([
      401,
      expect.objectContaining({
        detail: 'Invalid token',
      }),
    ]);

    expect(onEmailVerified).toHaveBeenCalledWith(users.get('u1@example.com'));

    await expect(
      fetch('/auth/login', {
        method: 'POST',
        headers: {
          'Content-type': 'application/json',
        },
        body: JSON.stringify({
          email: 'invalid@example.com',
          password: '123456',
        }),
      }),
    ).resolves.toEqual([
      401,
      expect.objectContaining({
        detail: 'User with email invalid@example.com not found',
      }),
    ]);

    let token: string = '';
    await expect(
      fetch<{ token: string }>('/auth/login', {
        method: 'POST',
        headers: {
          'Content-type': 'application/json',
        },
        body: JSON.stringify({
          email: 'u1@example.com',
          password: '123456',
        }),
      }).then((r) => {
        token = r[1].token;
        return r;
      }),
    ).resolves.toEqual([201, { token: expect.any(String) }]);

    const userTokens = await Promise.all(
      Array.from(users.keys()).map((email) => {
        return fetch<{ token: string }>('/auth/login', {
          method: 'POST',
          headers: {
            'Content-type': 'application/json',
          },
          body: JSON.stringify({
            email,
            password: '123456',
          }),
        }).then((r) => {
          return { email, token: r[1].token };
        });
      }),
    );

    await expect(
      Promise.all(
        userTokens.map((u) =>
          fetch('/auth/me', {
            headers: {
              Authorization: `Bearer ${u.token}`,
            },
          }).then((r) => r[1]),
        ),
      ),
    ).resolves.toEqual(userTokens.map((u) => filterUser(users.get(u.email)!)));

    await expect(fetch('/auth/token/refresh', {})).resolves.toEqual([
      401,
      expect.objectContaining({}),
    ]);

    await expect(
      fetch('/auth/token/refresh', {
        headers: {
          Authorization: `Bearer ${token}`,
        },
      }),
    ).resolves.toEqual([
      200,
      {
        token: expect.any(String),
        user: { id: '1', email: 'u1@example.com', permissions: ['test'] },
      },
    ]);

    await expect(
      fetch('/auth/me', {
        headers: {
          Authorization: `Bearer ${token}`,
        },
      }),
    ).resolves.toEqual([
      200,
      { id: '1', email: 'u1@example.com', permissions: ['test'] },
    ]);

    await expect(
      fetch('/auth/me', {
        headers: {
          // Should work without 'Bearer' as well
          Authorization: `${token}`,
        },
      }),
    ).resolves.toEqual([
      200,
      { id: '1', email: 'u1@example.com', permissions: ['test'] },
    ]);

    await expect(
      fetch('/auth/me', {
        headers: {
          // Should work without 'Bearer' as well
          Authorization: `ILLEGAL ${token}`,
        },
      }),
    ).resolves.toEqual([401, expect.objectContaining({})]);

    await expect(
      fetch('/auth/me', {
        headers: {
          cookie: `access_token=${token};`,
        },
      }),
    ).resolves.toEqual([
      200,
      { id: '1', email: 'u1@example.com', permissions: ['test'] },
    ]);

    await expect(
      fetch('/test', {
        headers: {
          Authorization: `Bearer ${token}`,
        },
      }),
    ).resolves.toEqual([200, { loggedIn: true }]);

    await expect(
      fetch('/test', {
        headers: {
          Authorization: `Bearer very invalid token`,
        },
      }),
    ).resolves.toEqual([200, { loggedIn: false }]);

    await expect(
      fetch('/test-2', {
        headers: {
          Authorization: `Bearer ${token}`,
        },
      }),
    ).resolves.toEqual([200, { loggedIn: true }]);

    await expect(
      fetch('/auth/reset', {
        method: 'POST',
        headers: {
          'Content-type': 'application/json',
        },
        body: JSON.stringify({ email: 'invalid@example.com' }),
      }),
    ).resolves.toEqual([202, undefined]);

    await expect(
      fetch('/auth/reset', {
        method: 'POST',
        headers: {
          'Content-type': 'application/json',
        },
        body: JSON.stringify({ email: 'u1@example.com' }),
      }),
    ).resolves.toEqual([202, undefined]);

    expect(onPasswordResetRequest).toHaveBeenCalledWith(
      users.get('u1@example.com'),
      expect.any(String),
    );

    const passwordResetToken = onPasswordResetRequest.mock.calls[0][1];
    expect(passwordResetToken).toEqual(expect.any(String));

    await expect(
      fetch(
        `/auth/reset/b1e5aef252116c3696f16239be12ef5c81753ebce602b4c1c60711d2d62c60771231`,
      ),
    ).resolves.toEqual([404, expect.objectContaining({})]);

    await expect(fetch(`/auth/reset/${passwordResetToken}`)).resolves.toEqual([
      200,
      undefined,
    ]);

    await expect(
      fetch('/auth/change-password', {
        method: 'POST',
        headers: {
          'Content-type': 'application/json',
        },
        body: JSON.stringify({
          password: '87654321',
          token: passwordResetToken,
        }),
      }),
    ).resolves.toEqual([200, undefined]);

    expect(onPasswordChanged).toHaveBeenCalledWith(
      users.get('u1@example.com'),
      expect.any(String),
    );

    await expect(
      fetch('/auth/change-password', {
        method: 'POST',
        headers: {
          'Content-type': 'application/json',
        },
        body: JSON.stringify({
          password: '87654321',
          token: passwordResetToken,
        }),
      }),
    ).resolves.toEqual([
      401,
      expect.objectContaining({
        detail: 'Invalid token',
      }),
    ]);

    await expect(
      baseFetch('/auth/logout', {
        redirect: 'manual',
        headers: { Authorization: `Bearer ${token}` },
      }).then((r) => [r.status, r.headers.get('set-cookie')]),
    ).resolves.toEqual([302, expect.any(String)]);

    await expect(
      baseFetch('/auth/logout', { redirect: 'manual' }).then((r) => [
        r.status,
        r.headers.get('set-cookie'),
      ]),
    ).resolves.toEqual([302, expect.any(String)]);

    await expect(
      fetch('/auth/me', {
        headers: {
          Authorization: `Bearer ${token}`,
        },
      }),
    ).resolves.toEqual([401, expect.objectContaining({})]);
  },
  { timeout: 10000 },
);

test('createAuthToken', async () => {
  const first = createAuthToken({});
  await new Promise((resolve) => setTimeout(resolve, 1000));
  const second = createAuthToken({});

  expect(first).not.toEqual(second);
});

test('decodeAuthToken', () => {
  const token = createAuthToken({ foo: 'bar' });
  expect(decodeAuthToken(token)).toEqual({
    exp: expect.any(Number),
    foo: 'bar',
    iat: expect.any(Number),
  });
});

test('decodeAuthToken: wrong secret', () => {
  const token = createAuthToken({ foo: 'bar' }, 'f00');
  expect(() => decodeAuthToken(token, 'b4r')).toThrow(
    'Failed to decode auth token: invalid signature',
  );
});

test('checkIfPasswordsMatch', async () => {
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
