import { randomUUID } from 'node:crypto';

import { DoesNotExistError } from '@devmoods/postgres';
import express from 'express';

import { createAuth, RedisTokenStorage } from '../../auth.js';
import { errorHandler } from '../../errors.js';
import { createExpressServer } from '../../listen.js';
import { after, before } from '../../middleware.js';
import { createRedis } from '../../redis.js';
import { createTestClient } from '../../vitest/index.js';
import { PasswordlessAuthProvider } from '../passwordless.js';

interface User {
  id: string;
  email: string;
  name: string;
}

const users = new Map<string, User>();
users.set('1', { id: '1', email: 'u1@example.com', name: 'User 1' });
users.set('2', { id: '2', email: 'u2@example.com', name: 'User 2' });

test.each(['application/json', 'text/html', '*/*'])(
  'auth/passwordless accept:%s',
  async (accept) => {
    const redis = createRedis();
    await redis.connect();

    async function getUserByEmail(email: string) {
      for (const user of users.values()) {
        if (user.email === email) {
          return user;
        }
      }
      throw new DoesNotExistError(`User with email ${email} not found`);
    }

    async function getUserById(id: string) {
      for (const user of users.values()) {
        if (user.id === id) {
          return user;
        }
      }
      throw new DoesNotExistError(`User with id ${id} not found`);
    }

    const onLoginRequest = vi.fn();

    const auth = createAuth({
      getUserById,
      providers: [
        PasswordlessAuthProvider({
          getUserByEmail,
          onLoginRequest,
        }),
      ],
      tokenStorage: new RedisTokenStorage(redis),
      filterUser: (user) => user,
    });

    const userId = randomUUID();

    const temporaryToken = await auth.createTemporaryToken({
      id: userId,
      email: 'test@example.com',
      name: 'Test',
    });

    expect(temporaryToken).toHaveLength(219);

    await auth.verifyTemporaryToken(temporaryToken, {
      id: userId,
      email: 'test@example.com',
      name: 'Test',
    });

    const app = express();
    const server = createExpressServer(app);
    app.use(before({ csrf: false }));
    app.use('/auth', auth.createRouter());
    app.use(after());
    app.use(errorHandler());

    const client = await createTestClient(server, {
      headers: { accept },
    });

    let response = await client.post('/auth/passwordless/request-token', {
      body: JSON.stringify({
        email: 'u1@example.com',
      }),
    });
    await expect(response).toMatchResponse(202);

    await client.post('/auth/passwordless/request-token', {
      body: JSON.stringify({
        email: 'u2@example.com',
      }),
    });

    await expect(response).toMatchResponse(202);

    response = await client.post('/auth/passwordless/request-token', {
      body: JSON.stringify({
        email: 'u3@example.com',
      }),
    });
    await expect(response).toMatchResponse(202, {
      challengeId: expect.any(String),
    });

    const challengeId = onLoginRequest.mock.calls[0][1];
    const token = onLoginRequest.mock.calls[0][2];
    const otp = onLoginRequest.mock.calls[0][3];

    expect(challengeId).toEqual(expect.any(String));
    expect(otp).toHaveLength(6);

    // This is legit
    response = await client.post(`/auth/passwordless/login`, {
      body: JSON.stringify({
        token,
        type: 'token',
      }),
    });

    if (accept === 'text/html') {
      await expect(response).toMatchResponse(302);
    } else {
      await expect(response).toMatchResponse(201, {
        token: expect.any(String),
      });
    }

    // Try to re-use token, this should not be possible
    response = await client.post(`/auth/passwordless/login`, {
      body: JSON.stringify({
        token,
        type: 'token',
      }),
    });

    await expect(response).toMatchResponse(
      401,
      expect.objectContaining({ detail: 'Invalid token not found' }),
    );

    // Use otp
    response = await client.post(`/auth/passwordless/login`, {
      body: JSON.stringify({
        challengeId,
        otp,
        type: 'otp',
      }),
    });

    if (accept === 'text/html') {
      await expect(response).toMatchResponse(302);
    } else {
      await expect(response).toMatchResponse(201, expect.objectContaining({}));
    }
  },
);

test('auth/passwordless rejects incomplete login payloads', async () => {
  const redis = createRedis();
  await redis.connect();

  async function getUserByEmail(email: string) {
    for (const user of users.values()) {
      if (user.email === email) {
        return user;
      }
    }
    throw new DoesNotExistError(`User with email ${email} not found`);
  }

  async function getUserById(id: string) {
    for (const user of users.values()) {
      if (user.id === id) {
        return user;
      }
    }
    throw new DoesNotExistError(`User with id ${id} not found`);
  }

  const auth = createAuth({
    getUserById,
    providers: [
      PasswordlessAuthProvider({
        getUserByEmail,
        onLoginRequest: vi.fn(),
      }),
    ],
    tokenStorage: new RedisTokenStorage(redis),
    filterUser: (user) => user,
  });

  const app = express();
  const server = createExpressServer(app);
  app.use(before({ csrf: false }));
  app.use('/auth', auth.createRouter());
  app.use(after());
  app.use(errorHandler());

  const client = await createTestClient(server, {
    headers: { accept: 'application/json' },
  });

  await expect(
    client.post('/auth/passwordless/login', {
      body: JSON.stringify({ type: 'otp', otp: '123456' }),
    }),
  ).resolves.toMatchResponse(
    400,
    expect.objectContaining({
      reason: 'OTP logins require challengeId and otp',
    }),
  );

  await expect(
    client.post('/auth/passwordless/login', {
      body: JSON.stringify({ type: 'token' }),
    }),
  ).resolves.toMatchResponse(
    400,
    expect.objectContaining({
      reason: 'Token logins require token',
    }),
  );

  await redis.close();
});

test('auth/passwordless concurrent logins with the same credential succeed once', async () => {
  const redis = createRedis();
  await redis.connect();

  const onLoginRequest = vi.fn();
  const auth = createAuth({
    getUserById: async (id) => users.get(id)!,
    providers: [
      PasswordlessAuthProvider({
        getUserByEmail: async (email) =>
          [...users.values()].find((user) => user.email === email)!,
        onLoginRequest,
      }),
    ],
    tokenStorage: new RedisTokenStorage(redis, `test-${randomUUID()}:`),
    filterUser: (user) => user,
  });

  const app = express();
  const server = createExpressServer(app);
  app.use(before({ csrf: false }));
  app.use('/auth', auth.createRouter());
  app.use(after());
  app.use(errorHandler());

  const client = await createTestClient(server, {
    headers: { accept: 'application/json' },
  });

  await client.post('/auth/passwordless/request-token', {
    body: JSON.stringify({ email: 'u1@example.com' }),
  });
  const [, challengeId, token, otp] = onLoginRequest.mock.calls[0];

  for (const body of [
    { type: 'token', token },
    { type: 'otp', challengeId, otp },
  ]) {
    const responses = await Promise.all(
      Array.from({ length: 5 }, () =>
        client.post('/auth/passwordless/login', {
          body: JSON.stringify(body),
        }),
      ),
    );
    expect(responses.map((r) => r.status).sort()).toEqual([
      201, 401, 401, 401, 401,
    ]);
  }

  await redis.close();
});
