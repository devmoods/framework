import * as crypto from 'node:crypto';

import express from 'express';

import {
  checkIfPasswordsMatch,
  createAccessToken,
  createAuth,
  decodeAccessToken,
  extractAccessTokenFromRequest,
  hashPassword,
  RedisTokenStorage,
  MemoryTokenStorage,
  type AnyUser,
  type AuthProvider,
} from '../auth.js';
import { BadRequest, errorHandler } from '../errors.js';
import { impress } from '../listen.js';
import { after, before, route } from '../middleware.js';
import { createRedis } from '../redis.js';
import { jsonSchema } from '../validate.js';
import { createTestClient } from '../vitest/index.js';

test.each(['application/json', 'text/html', '*/*'])(
  'auth provider api accept:%s',
  async (accept) => {
    const redis = createRedis();
    await redis.connect();

    interface DummyAuthProviderOptions<UserModel extends AnyUser> {
      getOrCreateUserById(id: string): Promise<UserModel>;
    }

    function DummyAuthProvider<UserModel extends AnyUser>(
      options: DummyAuthProviderOptions<UserModel>,
    ): AuthProvider<UserModel> {
      return {
        setupRoutes(router, context) {
          router.post(
            '/login',
            {
              request: jsonSchema<{ id: string }>({
                type: 'object',
                properties: { id: { type: 'string' } },
                required: ['id'],
              }),
            },
            async (req, res) => {
              const user = await options.getOrCreateUserById(req.body.id);
              return context.login(req, res, user);
            },
          );
        },
      };
    }

    interface User {
      id: string;
    }

    const users = new Map<string, User>();
    users.set('1', { id: '1' });

    const onUserLoggedIn = vi.fn();

    const getUserById = async (id: string) => {
      return users.get(id)!;
    };

    const tokenStorage = new RedisTokenStorage(redis, crypto.randomUUID());
    const auth = createAuth({
      getUserById,
      filterUser: (u) => u,
      tokenStorage,
      onUserLoggedIn,
      providers: [
        DummyAuthProvider({
          getOrCreateUserById: async (id) => {
            if (users.has(id)) {
              return users.get(id)!;
            }
            const user = { id };
            users.set(id, user);
            return user;
          },
        }),
      ],
    });

    const app = impress();
    app.use(before({ auth }));
    app.use('/auth', auth.createRouter());
    app.get(
      '/admin',
      auth.protect((u) => u.id === '1'),
      route(() => {
        return 200;
      }),
    );
    app.use(after());
    app.use(errorHandler());

    const client = await createTestClient(app, {
      headers: { accept, 'User-Agent': 'dummy' },
    });

    const user = users.get('1')!;

    await expect(client.get('/admin')).resolves.toMatchResponse(
      accept === 'text/html' ? 302 : 401,
    );
    await client.post('/auth/login', { body: JSON.stringify({ id: user.id }) });
    expect(onUserLoggedIn).toHaveBeenCalledWith(user, {
      ip: expect.any(String),
      userAgent: 'dummy',
      sessionId: expect.any(String),
    });

    await expect(client.get('/admin')).resolves.toMatchResponse(200);
    auth.setSessionTokenVersion('2');

    // Token not valid anymore since we changed the system version
    await expect(client.get('/admin')).resolves.toMatchResponse(
      accept === 'text/html' ? 302 : 401,
      accept === 'text/html'
        ? expect.stringContaining('Found')
        : expect.objectContaining({
            detail: 'Invalid token',
          }),
    );

    await client.post('/auth/login', { body: JSON.stringify({ id: user.id }) });
    await expect(client.get('/auth/me')).resolves.toMatchResponse(200, {
      id: user.id,
    });

    // User was deleted
    users.clear();
    await expect(client.get('/auth/me')).resolves.toMatchResponse(
      accept === 'text/html' ? 302 : 401,
    );

    await redis.close();
  },
);

test('failed onUserLoggedIn hook rolls back the session', async () => {
  const user = { id: '1' };
  const tokenStorage = new MemoryTokenStorage();
  const invalidate = vi.spyOn(tokenStorage, 'invalidate');

  const provider: AuthProvider<typeof user> = {
    setupRoutes(router, context) {
      router.post('/login', {}, (req, res) => context.login(req, res, user));
    },
  };

  const auth = createAuth({
    getUserById: async () => user,
    filterUser: (value) => value,
    tokenStorage,
    providers: [provider],
    onUserLoggedIn: async () => {
      throw new Error('post-login hook failed');
    },
  });

  const app = impress();
  app.use(before({ auth }));
  app.use('/auth', auth.createRouter());
  app.use(after());
  app.use(errorHandler());

  const client = await createTestClient(app);

  await expect(client.post('/auth/login')).resolves.toMatchResponse(500);
  expect(invalidate).toHaveBeenCalledOnce();

  const [sessionId] = invalidate.mock.calls[0]!;
  await expect(tokenStorage.get(sessionId)).resolves.toBeNull();
  const cookies = await client.cookieJar.getCookies('http://localhost');
  expect(cookies.some((cookie) => cookie.key === 'access_token')).toBe(false);
  await expect(client.get('/auth/me')).resolves.toMatchResponse(401);
});

test.each([false, true])(
  'auth middleware clears a token signed with the wrong secret (cleanup fails: %s)',
  async (cleanupFails) => {
    const tokenStorage = new MemoryTokenStorage();
    const auth = createAuth({
      getUserById: async (id) => ({ id }),
      filterUser: (user) => user,
      tokenStorage,
      providers: [],
    });
    const { token } = await createAccessToken(
      { uid: '1' },
      '1',
      'wrong-secret',
    );
    const sessionId = crypto.createHash('sha256').update(token).digest('hex');
    await tokenStorage.set(sessionId, '1', 3600);

    if (cleanupFails) {
      vi.spyOn(tokenStorage, 'invalidate').mockRejectedValue(
        new Error('storage unavailable'),
      );
    }

    const app = impress();
    app.use(before({ auth }));
    app.get(
      '/protected',
      route(() => 200),
    );
    app.use(after());
    app.use(errorHandler());

    const client = await createTestClient(app, {
      headers: { accept: 'application/json' },
    });
    await client.cookieJar.setCookie(
      `access_token=${token}`,
      'http://localhost',
    );

    await expect(client.get('/protected')).resolves.toMatchResponse(401);

    const cookies = await client.cookieJar.getCookies('http://localhost');
    expect(cookies.some((cookie) => cookie.key === 'access_token')).toBe(false);
    await expect(tokenStorage.get(sessionId)).resolves.toBe(
      cleanupFails ? '1' : null,
    );
  },
);

test('auth middleware keeps the cookie when a bearer token is rejected', async () => {
  const tokenStorage = new MemoryTokenStorage();
  const auth = createAuth({
    getUserById: async (id) => ({ id }),
    filterUser: (user) => user,
    tokenStorage,
    providers: [],
  });
  const valid = await createAccessToken({ uid: '1' });
  const invalid = await createAccessToken({ uid: '1' }, '1', 'wrong-secret');
  const sha256 = (token: string) =>
    crypto.createHash('sha256').update(token).digest('hex');
  await tokenStorage.set(sha256(valid.token), '1', 3600);
  await tokenStorage.set(sha256(invalid.token), '1', 3600);

  const app = impress();
  app.use(before({ auth }));
  app.get(
    '/protected',
    route(() => 200),
  );
  app.use(after());
  app.use(errorHandler());

  const client = await createTestClient(app, {
    headers: { accept: 'application/json' },
  });
  await client.cookieJar.setCookie(
    `access_token=${valid.token}`,
    'http://localhost',
  );

  await expect(
    client.get('/protected', {
      headers: { authorization: `Bearer ${invalid.token}` },
    }),
  ).resolves.toMatchResponse(401);

  await expect(tokenStorage.get(sha256(invalid.token))).resolves.toBeNull();
  await expect(tokenStorage.get(sha256(valid.token))).resolves.toBe('1');
  await expect(client.get('/protected')).resolves.toMatchResponse(200);
});

describe('near-expiry token', () => {
  const user = { id: '1' };
  let tokenStorage: MemoryTokenStorage;
  let sessionIds: Set<string>;
  let client: Awaited<ReturnType<typeof createTestClient>>;
  let token: string;

  const sha256 = (value: string) =>
    crypto.createHash('sha256').update(value).digest('hex');

  const liveSessionIds = async () => {
    const live = [];
    for (const sessionId of sessionIds) {
      if (await tokenStorage.get(sessionId)) {
        live.push(sessionId);
      }
    }
    return live;
  };

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });

    tokenStorage = new MemoryTokenStorage();
    sessionIds = new Set();
    const set = tokenStorage.set.bind(tokenStorage);
    vi.spyOn(tokenStorage, 'set').mockImplementation(async (key, ...rest) => {
      sessionIds.add(key);
      return set(key, ...rest);
    });

    const auth = createAuth({
      getUserById: async () => user,
      filterUser: (value) => value,
      tokenStorage,
      providers: [
        {
          setupRoutes(router, context) {
            router.post('/login', {}, (req, res) =>
              context.login(req, res, user),
            );
          },
        },
      ],
    });

    const app = impress();
    app.use(before({ auth }));
    app.use('/auth', auth.createRouter());
    app.post(
      '/logout',
      route(async (req, res) => {
        await auth.logout(req, res);
        return 204;
      }),
    );
    app.use(after());
    app.use(errorHandler());

    client = await createTestClient(app);
    const response = await client.post<{ token: string }>('/auth/login');
    token = response.jsonData!.token;
    expect(await liveSessionIds()).toEqual([sha256(token)]);

    // Less than 25% of the token lifetime is left
    vi.setSystemTime(Date.now() + 50 * 60 * 1000);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test('explicit refresh creates exactly one replacement session', async () => {
    const response = await client.post<{ token: string }>(
      '/auth/token/refresh',
      { headers: { Authorization: `Bearer ${token}` } },
    );

    expect(response).toMatchResponse(200, {
      token: expect.any(String),
      user,
    });
    const refreshedToken = response.jsonData!.token;
    expect(refreshedToken).not.toEqual(token);
    expect(sessionIds.size).toBe(2);
    expect(await liveSessionIds()).toEqual([sha256(refreshedToken)]);

    const cookies = await client.cookieJar.getCookies('http://localhost');
    expect(cookies.find((c) => c.key === 'access_token')?.value).toBe(
      refreshedToken,
    );
  });

  test('protected route accepts the token rotated earlier in the request', async () => {
    await expect(
      client.get('/auth/me', {
        headers: { Authorization: `Bearer ${token}` },
      }),
    ).resolves.toMatchResponse(200, user);
    expect(await liveSessionIds()).toHaveLength(1);
  });

  test('logout invalidates the token rotated earlier in the request', async () => {
    await expect(
      client.post('/logout', {
        headers: { Authorization: `Bearer ${token}` },
      }),
    ).resolves.toMatchResponse(204);
    expect(await liveSessionIds()).toEqual([]);
  });
});

test('createAccessToken()', async () => {
  vi.useFakeTimers();
  const first = await createAccessToken({});
  vi.advanceTimersByTime(1000);
  const second = await createAccessToken({});

  expect(first).not.toEqual(second);
  vi.useRealTimers();
});

test('decodeAccessToken()', async () => {
  const { token } = await createAccessToken({ foo: 'bar' });

  await expect(decodeAccessToken(token)).resolves.toEqual({
    exp: expect.any(Number),
    foo: 'bar',
    iat: expect.any(Number),
    jti: expect.any(String),
    v: '1',
  });
});

test('decodeAccessToken() wrong secret', async () => {
  const { token } = await createAccessToken({ foo: 'bar' }, '1', 'f00');
  await expect(decodeAccessToken(token, 'b4r')).rejects.toThrow(
    'Failed to decode auth token: signature verification failed',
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

test('auth.createOtp', async () => {
  const auth = createAuth({
    getUserById: async (id) => ({ id }),
    filterUser: (u) => u,
    tokenStorage: new MemoryTokenStorage(),
    providers: [],
  });

  const user = { id: '1' };
  const { challengeId, otp } = await auth.createOtp(user);
  expect(challengeId).toEqual(expect.any(String));
  expect(otp).toEqual(expect.stringMatching(/^\d{6}$/));

  await expect(auth.verifyOtp(challengeId, otp, user, false)).resolves.toEqual(
    user.id,
  );
  await expect(
    auth.verifyOtp(challengeId, otp, { id: '2' }, false),
  ).rejects.toThrow('Invalid OTP');
  await expect(auth.verifyOtp(challengeId, '123456', user)).rejects.toThrow(
    'Invalid OTP',
  );
});

test('auth.createOtp invalidates malformed and exhausted challenges', async () => {
  const tokenStorage = new MemoryTokenStorage();
  const auth = createAuth({
    getUserById: async (id) => ({ id }),
    filterUser: (u) => u,
    tokenStorage,
    providers: [],
  });

  await tokenStorage.set('otp:broken', '{', 1000);
  await expect(auth.verifyOtp('broken', '123456', null)).rejects.toThrow(
    'Invalid OTP',
  );
  await expect(tokenStorage.get('otp:broken')).resolves.toBeNull();

  await tokenStorage.set(
    'otp:short-hash',
    JSON.stringify({ uid: '1', otpHash: 'abc', attempts: 0, maxAttempts: 5 }),
    1000,
  );
  await expect(
    auth.verifyOtp('short-hash', '123456', { id: '1' }),
  ).rejects.toThrow('Invalid OTP');

  const { challengeId, otp } = await auth.createOtp({ id: '1' });

  for (let i = 0; i < 4; i++) {
    await expect(
      auth.verifyOtp(challengeId, '000000', { id: '1' }, false),
    ).rejects.toThrow('Invalid OTP');
  }

  await expect(
    auth.verifyOtp(challengeId, '000000', { id: '1' }, false),
  ).rejects.toThrow('Invalid OTP');
  await expect(tokenStorage.get(`otp:${challengeId}`)).resolves.toBeNull();
  await expect(auth.verifyOtp(challengeId, otp, { id: '1' })).rejects.toThrow(
    'Invalid OTP',
  );
});

describe.each([
  ['memory', async () => [new MemoryTokenStorage(), async () => {}]],
  [
    'redis',
    async () => {
      const redis = createRedis();
      await redis.connect();
      return [
        new RedisTokenStorage(redis, `test-${crypto.randomUUID()}:`),
        () => redis.close(),
      ];
    },
  ],
] as const)('one-time credentials are atomic (%s)', (_, setup) => {
  let tokenStorage: MemoryTokenStorage | RedisTokenStorage;
  let teardown: () => Promise<void>;
  let auth: ReturnType<typeof createAuth<{ id: string }>>;

  beforeEach(async () => {
    [tokenStorage, teardown] = (await setup()) as [
      MemoryTokenStorage | RedisTokenStorage,
      () => Promise<void>,
    ];
    auth = createAuth({
      getUserById: async (id) => ({ id }),
      filterUser: (u) => u,
      tokenStorage,
      providers: [],
    });
  });

  afterEach(async () => {
    await teardown();
  });

  test('temporary token is consumed at most once', async () => {
    const user = { id: '1' };
    const token = await auth.createTemporaryToken(user);

    const results = await Promise.allSettled(
      Array.from({ length: 5 }, () => auth.verifyTemporaryToken(token, user)),
    );

    expect(results.filter((r) => r.status === 'fulfilled')).toEqual([
      { status: 'fulfilled', value: '1' },
    ]);
    await expect(tokenStorage.get(token)).resolves.toBeNull();
  });

  test('OTP is consumed at most once', async () => {
    const user = { id: '1' };
    const { challengeId, otp } = await auth.createOtp(user);

    const results = await Promise.allSettled(
      Array.from({ length: 5 }, () => auth.verifyOtp(challengeId, otp, user)),
    );

    expect(results.filter((r) => r.status === 'fulfilled')).toEqual([
      { status: 'fulfilled', value: '1' },
    ]);
    await expect(tokenStorage.get(`otp:${challengeId}`)).resolves.toBeNull();
  });

  test('concurrent wrong OTP attempts are all counted', async () => {
    const user = { id: '1' };
    const { challengeId, otp } = await auth.createOtp(user);

    const results = await Promise.allSettled(
      Array.from({ length: 5 }, () =>
        auth.verifyOtp(challengeId, '000000', user),
      ),
    );

    expect(results.every((r) => r.status === 'rejected')).toBe(true);
    await expect(tokenStorage.get(`otp:${challengeId}`)).resolves.toBeNull();
    await expect(auth.verifyOtp(challengeId, otp, user)).rejects.toThrow(
      'Invalid OTP',
    );
  });

  test('correct OTP still succeeds when racing a wrong attempt', async () => {
    const user = { id: '1' };
    const { challengeId, otp } = await auth.createOtp(user);

    const [wrong, correct] = await Promise.allSettled([
      auth.verifyOtp(challengeId, '000000', user),
      auth.verifyOtp(challengeId, otp, user),
    ]);

    expect(wrong.status).toEqual('rejected');
    expect(correct).toEqual({ status: 'fulfilled', value: '1' });
  });
});

test('auth.createTemporaryToken', async () => {
  const tokenStorage = new MemoryTokenStorage();
  const auth = createAuth({
    getUserById: async (id) => ({ id }),
    filterUser: (u) => u,
    tokenStorage,
    providers: [],
  });

  const user = { id: '1' };

  const temporaryToken = await auth.createTemporaryToken(user);
  expect(temporaryToken).toEqual(expect.stringMatching(/^[a-zA-Z0-9_-]+$/));

  await expect(
    auth.verifyTemporaryToken(temporaryToken, user, false),
  ).resolves.toEqual(user.id);

  const numericUser = { id: 42 };
  const numericTemporaryToken = await auth.createTemporaryToken(numericUser);
  expect(auth.decodeTemporaryToken(numericTemporaryToken).payload.uid).toEqual(
    String(numericUser.id),
  );
  await expect(
    auth.verifyTemporaryToken(numericTemporaryToken, numericUser, false),
  ).resolves.toEqual(String(numericUser.id));

  await expect(
    auth.verifyTemporaryToken(temporaryToken, { id: '2' }, false),
  ).rejects.toThrow('Invalid user 2');

  await expect(auth.verifyTemporaryToken('gdsgs', user, false)).rejects.toThrow(
    'Invalid token',
  );

  vi.useFakeTimers();
  try {
    await tokenStorage.set(temporaryToken, '2', 1);
    await expect(
      auth.verifyTemporaryToken(temporaryToken, user, false),
    ).rejects.toThrow('Invalid user 1');

    vi.advanceTimersByTime(1000);
    await expect(
      auth.verifyTemporaryToken(temporaryToken, user, false),
    ).rejects.toThrow('Invalid token not found');
  } finally {
    vi.useRealTimers();
  }

  await tokenStorage.set(temporaryToken, '1', 1000);
  await expect(
    auth.verifyTemporaryToken(temporaryToken, user),
  ).resolves.toEqual(user.id);
});
