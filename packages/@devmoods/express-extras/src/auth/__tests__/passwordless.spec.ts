import { randomUUID } from 'node:crypto';

import { DoesNotExistError } from '@devmoods/postgres';

import {
  createAuth,
  MemoryTokenStorage,
  RedisTokenStorage,
} from '../../auth.js';
import { errorHandler } from '../../errors.js';
import { createExpressServer } from '../../listen.js';
import { after, before } from '../../middleware.js';
import { createRedis } from '../../redis.js';
import { createRouter } from '../../router.js';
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

    const app = createRouter();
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

  const app = createRouter();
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

  const app = createRouter();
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

    expect(responses.map((r) => r.status).sort((a, b) => a - b)).toEqual([
      201, 401, 401, 401, 401,
    ]);
  }

  await redis.close();
});

test.each(['token', 'otp'] as const)(
  'auth/passwordless calls onEmailProved before the session is made, type:%s',
  async (type) => {
    const redis = createRedis();
    await redis.connect();

    // Made by somebody else with the email of the owner
    let account = {
      id: '1',
      email: 'owner@example.com',
      password: 'secret',
      isEmailVerified: false,
    };

    const onLoginRequest = vi.fn();
    const onUserLoggedIn = vi.fn();
    const onEmailProved = vi.fn(async (user: typeof account) => {
      account = { ...user, password: '', isEmailVerified: true };
      await auth.endSessions(user.id);
    });

    const auth = createAuth<typeof account>({
      getUserById: async () => account,
      onUserLoggedIn,
      providers: [
        PasswordlessAuthProvider({
          getUserByEmail: async () => account,
          onLoginRequest,
          onEmailProved,
        }),
      ],
      tokenStorage: new RedisTokenStorage(redis, `test-${randomUUID()}:`),
      filterUser: (user) => user,
    });

    const app = createRouter();
    const server = createExpressServer(app);
    app.use(before({ csrf: false }));
    app.use('/auth', auth.createRouter());
    app.use(after());
    app.use(errorHandler());

    const client = await createTestClient(server, {
      headers: { accept: 'application/json' },
    });
    const me = (token: string) =>
      client.get('/auth/me', { headers: { authorization: `Bearer ${token}` } });

    const requestLogin = async () => {
      await client.post('/auth/passwordless/request-token', {
        body: JSON.stringify({ email: account.email }),
      });
      const [, challengeId, token, otp] = onLoginRequest.mock.lastCall!;
      return type === 'token' ? { type, token } : { type, challengeId, otp };
    };

    const logIn = (body: object) =>
      client.post('/auth/passwordless/login', { body: JSON.stringify(body) });

    const attacker = await auth.createSession(account);

    await expect(me(attacker.token)).resolves.toMatchResponse(200);

    // Not called for a login that is not valid
    await expect(
      logIn(
        type === 'token'
          ? { type, token: 'wrong' }
          : { type, challengeId: randomUUID(), otp: '000000' },
      ),
    ).resolves.toMatchResponse(401);
    expect(onEmailProved).not.toHaveBeenCalled();

    // No login if it fails
    onEmailProved.mockRejectedValueOnce(new Error('Database is down'));

    await expect(logIn(await requestLogin())).resolves.toMatchResponse(500);
    expect(onUserLoggedIn).not.toHaveBeenCalled();

    const response = await logIn(await requestLogin());

    await expect(response).toMatchResponse(201);
    expect(onEmailProved).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: '1', isEmailVerified: false }),
    );
    expect(onUserLoggedIn).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ password: '', isEmailVerified: true }),
      expect.anything(),
    );

    await expect(me(attacker.token)).resolves.toMatchResponse(401);

    const { token } = response.jsonData as { token: string };

    await expect(me(token)).resolves.toMatchResponse(
      200,
      expect.objectContaining({ isEmailVerified: true }),
    );

    await redis.close();
  },
);

test('auth/passwordless rejects anonymous tokens and missing users as 401, propagates unexpected errors', async () => {
  const getUserById = vi.fn();
  const auth = createAuth({
    getUserById,
    providers: [
      PasswordlessAuthProvider({
        getUserByEmail: async () => null,
        onLoginRequest: vi.fn(),
      }),
    ],
    tokenStorage: new MemoryTokenStorage(),
    filterUser: (user) => user,
  });

  const app = createRouter();
  app.use(before({ csrf: false }));
  app.use('/auth', auth.createRouter());
  app.use(after());
  app.use(errorHandler());

  const client = await createTestClient(app, {
    headers: { accept: 'application/json' },
  });

  // Anonymous token is rejected before hitting getUserById
  const anonymousToken = await auth.createTemporaryToken(null);

  await expect(
    client.post('/auth/passwordless/login', {
      body: JSON.stringify({ type: 'token', token: anonymousToken }),
    }),
  ).resolves.toMatchResponse(
    401,
    expect.objectContaining({ detail: 'Anonymous token' }),
  );
  expect(getUserById).not.toHaveBeenCalled();

  // DoesNotExistError from getUserById maps to 401
  const token1 = await auth.createTemporaryToken(
    { id: 'deleted-1' },
    { purpose: 'passwordless-login' },
  );
  getUserById.mockRejectedValueOnce(new DoesNotExistError('User not found'));

  await expect(
    client.post('/auth/passwordless/login', {
      body: JSON.stringify({ type: 'token', token: token1 }),
    }),
  ).resolves.toMatchResponse(401);

  // Null/undefined result from getUserById maps to 401
  const token2 = await auth.createTemporaryToken(
    { id: 'deleted-2' },
    { purpose: 'passwordless-login' },
  );
  getUserById.mockResolvedValueOnce(null);

  await expect(
    client.post('/auth/passwordless/login', {
      body: JSON.stringify({ type: 'token', token: token2 }),
    }),
  ).resolves.toMatchResponse(401);

  // Unexpected DB errors still propagate as 500
  const token3 = await auth.createTemporaryToken(
    { id: 'db-down' },
    { purpose: 'passwordless-login' },
  );
  getUserById.mockRejectedValueOnce(new Error('DB offline'));

  await expect(
    client.post('/auth/passwordless/login', {
      body: JSON.stringify({ type: 'token', token: token3 }),
    }),
  ).resolves.toMatchResponse(500);
});

test('POST /passwordless/request-token applies jitter on known, unknown and failed requests', async () => {
  const jitter = vi.fn().mockResolvedValue(undefined);
  const onLoginRequest = vi.fn().mockResolvedValue(undefined);
  const provider = PasswordlessAuthProvider<User>({
    async getUserByEmail(email) {
      return email === 'u1@example.com' ? users.get('1')! : null;
    },
    onLoginRequest,
  });

  const router = createRouter();
  provider.setupRoutes(router, {
    filterUser: (u) => u,
    tokenStorage: null as any,
    setCurrentUser: vi.fn(),
    createTemporaryToken: vi.fn().mockResolvedValue('tok'),
    verifyTemporaryToken: vi.fn(),
    decodeTemporaryToken: vi.fn(),
    createOtp: vi.fn().mockResolvedValue({ challengeId: 'c1', otp: '123456' }),
    verifyOtp: vi.fn(),
    middleware: () => (_req, _res, next) => next(),
    login: vi.fn(),
    endSessions: vi.fn(),
    getUserById: vi.fn(),
    jitter,
  });

  const app = createRouter();
  app.use(before({ csrf: false }));
  app.use('/auth', router);
  app.use(errorHandler());

  const client = await createTestClient(app, {
    headers: { accept: 'application/json' },
  });
  const requestToken = (email: string) =>
    client.post('/auth/passwordless/request-token', {
      body: JSON.stringify({ email }),
    });

  await expect(requestToken('u1@example.com')).resolves.toMatchResponse(202, {
    challengeId: 'c1',
  });
  expect(onLoginRequest).toHaveBeenCalledTimes(1);
  expect(jitter).toHaveBeenCalledTimes(1);

  await expect(requestToken('missing@example.com')).resolves.toMatchResponse(
    202,
    { challengeId: expect.any(String) },
  );
  expect(onLoginRequest).toHaveBeenCalledTimes(1);
  expect(jitter).toHaveBeenCalledTimes(2);

  // A failing onLoginRequest still waits before the error is sent
  onLoginRequest.mockRejectedValueOnce(new Error('mail down'));

  await expect(requestToken('u1@example.com')).resolves.toMatchResponse(500);
  expect(jitter).toHaveBeenCalledTimes(3);

  for (const [duration] of jitter.mock.calls) {
    expect(duration).toEqual(expect.any(Number));
  }
});

test('auth/passwordless keeps next from the request to the page after the login', async () => {
  const onLoginRequest = vi.fn();
  const auth = createAuth({
    getUserById: async (id) => users.get(id)!,
    providers: [
      PasswordlessAuthProvider({
        getUserByEmail: async () => users.get('1')!,
        onLoginRequest,
      }),
    ],
    tokenStorage: new MemoryTokenStorage(),
    filterUser: (user) => user,
  });

  const app = createRouter();
  app.use(before({ csrf: false }));
  app.use('/auth', auth.createRouter());
  app.use(after());
  app.use(errorHandler());

  const client = await createTestClient(createExpressServer(app), {
    headers: { accept: 'text/html' },
  });

  for (const [next, expected] of [
    [undefined, '/'],
    ['/bookings?a=b', '/bookings?a=b'],
    ['//evil.example', '/'],
  ]) {
    await expect(
      client.post('/auth/passwordless/request-token', {
        body: JSON.stringify({ email: 'u1@example.com', next }),
      }),
    ).resolves.toMatchResponse(202);

    const [, , token, , nextForEmail] = onLoginRequest.mock.lastCall!;

    expect(nextForEmail).toBe(expected);

    const response = await client.post('/auth/passwordless/login', {
      body: JSON.stringify({ type: 'token', token, next }),
    });

    await expect(response).toMatchResponse(302);
    expect(response.headers.get('location')).toBe(expected);
  }
});
