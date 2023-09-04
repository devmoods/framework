import { createFetch } from '@devmoods/fetch';
import express from 'express';
import { expect, test, vi } from 'vitest';

import {
  EmailAndPasswordAuthProvider,
  checkIfPasswordsMatch,
  createAuth,
  createAuthToken,
  decodeAuthToken,
  hashPassword,
} from '../auth.js';
import { createExpressServer } from '../listen.js';
import { before, route } from '../middleware.js';
import { DoesNotExistError } from '../postgres.js';
import { createRedis } from '../redis.js';

test('app with auth', async () => {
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
  }

  const users = new Map<string, User>();
  for (let i = 0; i < 30; i++) {
    const email = `u${i}@example.com`;
    users.set(email, {
      id: `${i}`,
      email,
      password: await hashPassword('123456'),
    });
  }

  async function getUser(id: string) {
    const user = users.get(id);
    if (user == null) {
      throw new DoesNotExistError('User not found');
    }
    return user;
  }

  const filterUser = (user: User) => {
    const { password, ...rest } = user;
    return rest;
  };

  const auth = createAuth<User>({
    async getUserByToken(token) {
      return getUser(token.email);
    },
    redis,
    providers: [
      EmailAndPasswordAuthProvider({
        async login(email, verifyPassword) {
          const user = await getUser(email);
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
  server.start();

  expect(auth.createTemporaryToken({} as any)).rejects.toThrow();

  const fetch = createFetch({
    getRootUrl: () => `http://localhost:${server.port}`,
  });

  await expect(fetch('/auth/me')).rejects.toThrow('401');

  await expect(fetch('/auth/login', { method: 'POST' })).rejects.toThrow(
    'Bad Request',
  );

  await expect(
    fetch('/auth/verify-email-request', {
      method: 'POST',
      headers: {
        'Content-type': 'application/json',
      },
      body: JSON.stringify({
        email: 'u1@example.com',
      }),
    }).then((r) => r.status),
  ).resolves.toEqual(202);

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
        email: 'invalid@example.com',
        token: emailVerificationToken,
      }),
    }).then((r) => r.status),
  ).rejects.toThrow('400');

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
    }).then((r) => r.status),
  ).resolves.toEqual(200);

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
    }).then((r) => r.status),
  ).rejects.toThrow('400');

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
  ).rejects.toThrow('Unauthorized');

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
      token = r.jsonData!.token;
      return r.jsonData;
    }),
  ).resolves.toEqual({ token: expect.any(String) });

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
        const token = r.jsonData!.token;
        return { email, token };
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
        }).then((r) => r.jsonData),
      ),
    ),
  ).resolves.toEqual(userTokens.map((u) => filterUser(users.get(u.email)!)));

  await expect(
    fetch('/auth/token/refresh', {}).then((r) => r.jsonData),
  ).rejects.toThrow('401');

  await expect(
    fetch('/auth/token/refresh', {
      headers: {
        Authorization: `Bearer ${token}`,
      },
    }).then((r) => r.jsonData),
  ).resolves.toEqual({
    token: expect.any(String),
    user: { id: '1', email: 'u1@example.com' },
  });

  await expect(
    fetch('/auth/me', {
      headers: {
        Authorization: `Bearer ${token}`,
      },
    }).then((r) => r.jsonData),
  ).resolves.toEqual({ id: '1', email: 'u1@example.com' });

  await expect(
    fetch('/auth/me', {
      headers: {
        // Should work without 'Bearer' as well
        Authorization: `${token}`,
      },
    }).then((r) => r.jsonData),
  ).resolves.toEqual({ id: '1', email: 'u1@example.com' });

  await expect(
    fetch('/auth/me', {
      headers: {
        // Should work without 'Bearer' as well
        Authorization: `ILLEGAL ${token}`,
      },
    }).then((r) => r.jsonData),
  ).rejects.toThrow('401');

  await expect(
    fetch('/auth/me', {
      headers: {
        cookie: `access_token=${token};`,
      },
    }).then((r) => r.jsonData),
  ).resolves.toEqual({ id: '1', email: 'u1@example.com' });

  await expect(
    fetch('/test', {
      headers: {
        Authorization: `Bearer ${token}`,
      },
    }).then((r) => r.jsonData),
  ).resolves.toEqual({ loggedIn: true });

  await expect(
    fetch('/test', {
      headers: {
        Authorization: `Bearer very invalid token`,
      },
    }).then((r) => r.jsonData),
  ).resolves.toEqual({
    loggedIn: false,
  });

  await expect(
    fetch('/auth/reset', {
      method: 'POST',
      headers: {
        'Content-type': 'application/json',
      },
      body: JSON.stringify({ email: 'invalid@example.com' }),
    }).then((r) => r.status),
  ).resolves.toEqual(202);

  await expect(
    fetch('/auth/reset', {
      method: 'POST',
      headers: {
        'Content-type': 'application/json',
      },
      body: JSON.stringify({ email: 'u1@example.com' }),
    }).then((r) => r.status),
  ).resolves.toEqual(202);

  expect(onPasswordResetRequest).toHaveBeenCalledWith(
    users.get('u1@example.com'),
    expect.any(String),
  );

  const passwordResetToken = onPasswordResetRequest.mock.calls[0][1];
  expect(passwordResetToken).toEqual(expect.any(String));

  await expect(
    fetch(
      `/auth/reset/b1e5aef252116c3696f16239be12ef5c81753ebce602b4c1c60711d2d62c60771231`,
    ).then((r) => r.status),
  ).rejects.toThrow('404');

  await expect(
    fetch(`/auth/reset/${passwordResetToken}`).then((r) => r.status),
  ).resolves.toEqual(200);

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
    }).then((r) => r.status),
  ).resolves.toEqual(200);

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
  ).rejects.toThrow('400');

  await expect(
    fetch('/auth/logout', {
      redirect: 'manual',
      headers: { Authorization: `Bearer ${token}` },
    }).then((r) => [r.status, r.headers.get('set-cookie')]),
  ).resolves.toEqual([302, expect.any(String)]);

  await expect(
    fetch('/auth/logout', { redirect: 'manual' }).then((r) => [
      r.status,
      r.headers.get('set-cookie'),
    ]),
  ).resolves.toEqual([302, expect.any(String)]);

  await expect(
    fetch('/auth/me', {
      headers: {
        Authorization: `Bearer ${token}`,
      },
    }).then((r) => r.jsonData),
  ).rejects.toThrow('401');
});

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
  const realPassword = await hashPassword('123456');
  await expect(checkIfPasswordsMatch(realPassword, '12345')).rejects.toThrow(
    'Passwords do not match',
  );

  await expect(checkIfPasswordsMatch('', '12345')).rejects.toThrow(
    'User has no defined password',
  );

  await expect(checkIfPasswordsMatch(realPassword, '123456')).resolves.toEqual(
    true,
  );
});
