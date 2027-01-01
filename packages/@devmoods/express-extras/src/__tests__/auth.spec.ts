import * as crypto from 'node:crypto';

import { overrideConfig } from '@devmoods/config';
import { DoesNotExistError } from '@devmoods/postgres';
import { jwtVerify, SignJWT } from 'jose';

import { createAppFetch } from '../appFetch.js';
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
import { getLogger } from '../logger.js';
import { after, before, route } from '../middleware.js';
import { createRedis } from '../redis.js';
import { createRouter } from '../router.js';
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

test('refreshing without a token does not create a session', async () => {
  const user = { id: '1' };
  const tokenStorage = new MemoryTokenStorage();
  const set = vi.spyOn(tokenStorage, 'set');
  const auth = createAuth({
    getUserById: async () => user,
    filterUser: (value) => value,
    tokenStorage,
    providers: [
      {
        setupRoutes(router, context) {
          router.post('/refresh', {}, (req, res) =>
            context.login(req, res, user, true),
          );
        },
      },
    ],
  });

  const app = impress();
  app.use(before({ auth }));
  app.use('/auth', auth.createRouter());
  app.use(after());
  app.use(errorHandler());

  const client = await createTestClient(app);

  await expect(client.post('/auth/refresh')).resolves.toMatchResponse(401);
  expect(set).not.toHaveBeenCalled();
});

test('createSession() returns a token for a new session', async () => {
  const user = { id: '1' };
  const tokenStorage = new MemoryTokenStorage();
  const onUserLoggedIn = vi.fn();
  const auth = createAuth({
    getUserById: async () => user,
    filterUser: (value) => value,
    tokenStorage,
    providers: [],
    onUserLoggedIn,
  });

  const app = impress();
  app.use(before({ auth }));
  app.use('/auth', auth.createRouter());
  app.use(after());
  app.use(errorHandler());

  const client = await createTestClient(app);
  const { token, sessionId } = await auth.createSession(user);

  await expect(decodeAccessToken(token)).resolves.toMatchObject({
    uid: '1',
    sid: sessionId,
  });
  await expect(tokenStorage.get(sessionId)).resolves.toBe('1');
  await expect(
    client.get('/auth/me', { headers: { Authorization: `Bearer ${token}` } }),
  ).resolves.toMatchResponse(200, user);
  expect(onUserLoggedIn).not.toHaveBeenCalled();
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

describe('sessions', () => {
  const user = { id: '1' };
  let tokenStorage: MemoryTokenStorage;
  let storedKeys: Set<string>;
  let client: Awaited<ReturnType<typeof createTestClient>>;
  let token: string;

  const sha256 = (value: string) =>
    crypto.createHash('sha256').update(value).digest('hex');

  const liveSessions = async () => {
    const live = [];

    for (const key of storedKeys) {
      if (await tokenStorage.get(key)) {
        live.push(key);
      }
    }
    return live;
  };

  const sessionOf = async (value: string) =>
    (await decodeAccessToken(value)).sid as string;

  const bearer = (value: string) => ({
    headers: { Authorization: `Bearer ${value}` },
  });

  const cookieToken = async () =>
    (await client.cookieJar.getCookies('http://localhost')).find(
      (cookie) => cookie.key === 'access_token',
    )?.value;

  // Less than 25% of the token lifetime is left
  const nearExpiry = () => vi.setSystemTime(Date.now() + 50 * 60 * 1000);

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });

    tokenStorage = new MemoryTokenStorage();
    storedKeys = new Set();
    const set = tokenStorage.set.bind(tokenStorage);
    vi.spyOn(tokenStorage, 'set').mockImplementation(async (key, ...rest) => {
      storedKeys.add(key);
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

    expect(await liveSessions()).toEqual([await sessionOf(token)]);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test('explicit refresh near expiry keeps one session', async () => {
    nearExpiry();
    const response = await client.post<{ token: string }>(
      '/auth/token/refresh',
      bearer(token),
    );

    await expect(response).toMatchResponse(200, {
      token: expect.any(String),
      user,
    });

    const refreshedToken = response.jsonData!.token;

    expect(refreshedToken).not.toEqual(token);
    expect(await sessionOf(refreshedToken)).toEqual(await sessionOf(token));
    expect(await liveSessions()).toEqual([await sessionOf(token)]);
    expect(await cookieToken()).toBe(refreshedToken);
  });

  test('refresh extends the session', async () => {
    nearExpiry();
    await client.post('/auth/token/refresh');

    // Past the expiry of the original session
    vi.setSystemTime(Date.now() + 30 * 60 * 1000);

    await expect(client.get('/auth/me')).resolves.toMatchResponse(200, user);
  });

  test('bearer token still works after it was rotated', async () => {
    nearExpiry();

    await expect(
      client.get('/auth/me', bearer(token)),
    ).resolves.toMatchResponse(200, user);
    await expect(
      client.get('/auth/me', bearer(token)),
    ).resolves.toMatchResponse(200, user);
    expect(await liveSessions()).toHaveLength(1);
  });

  test('parallel requests near expiry keep one session', async () => {
    nearExpiry();
    await Promise.all(
      Array.from({ length: 5 }, () => client.get('/auth/me', bearer(token))),
    );

    expect(await liveSessions()).toEqual([await sessionOf(token)]);
  });

  test('logout ends the session for every token of it', async () => {
    nearExpiry();
    const response = await client.post<{ token: string }>(
      '/auth/token/refresh',
      bearer(token),
    );
    const refreshedToken = response.jsonData!.token;

    await expect(
      client.post('/logout', bearer(refreshedToken)),
    ).resolves.toMatchResponse(204);
    expect(await liveSessions()).toEqual([]);
    await expect(
      client.get('/auth/me', bearer(token)),
    ).resolves.toMatchResponse(401);
  });

  test('refresh after the session ended returns no token', async () => {
    vi.spyOn(tokenStorage, 'touch').mockResolvedValue(false);

    await expect(
      client.post('/auth/token/refresh', bearer(token)),
    ).resolves.toMatchResponse(200, { token: null, user: null });
  });

  test('token without a session id keeps its session when rotated', async () => {
    const { token: legacyToken } = await createAccessToken({ uid: user.id });
    await tokenStorage.set(sha256(legacyToken), user.id, 3600);
    nearExpiry();

    const response = await client.get('/auth/me', bearer(legacyToken));

    await expect(response).toMatchResponse(200, user);

    const rotatedToken = (await cookieToken())!;

    expect(await sessionOf(rotatedToken)).toEqual(sha256(legacyToken));

    const refreshResponse = await client.post<{ token: string }>(
      '/auth/token/refresh',
      bearer(legacyToken),
    );

    expect(await sessionOf(refreshResponse.jsonData!.token)).toEqual(
      sha256(legacyToken),
    );
    expect(await liveSessions()).toEqual([
      await sessionOf(token),
      sha256(legacyToken),
    ]);

    // Logging out with the new token ends the session of the old one
    await expect(
      client.post('/logout', bearer(rotatedToken)),
    ).resolves.toMatchResponse(204);
    expect(await liveSessions()).toEqual([await sessionOf(token)]);
    await expect(
      client.get('/auth/me', bearer(legacyToken)),
    ).resolves.toMatchResponse(401);
  });

  test("a forged session id can not end somebody else's session", async () => {
    const forge = async (sid: unknown) =>
      (await createAccessToken({ uid: user.id, sid }, '1', 'wrong-secret'))
        .token;

    const forgedToken = await forge((await decodeAccessToken(token)).sid);

    await expect(
      client.get('/auth/me', bearer(forgedToken)),
    ).resolves.toMatchResponse(401);
    await expect(
      client.post('/logout', bearer(forgedToken)),
    ).resolves.toMatchResponse(401);

    // Unknown session, so the middleware lets it through to logout
    await expect(
      client.post('/logout', bearer(await forge(crypto.randomUUID()))),
    ).resolves.toMatchResponse(204);

    expect(await liveSessions()).toEqual([await sessionOf(token)]);
    await expect(
      client.get('/auth/me', bearer(token)),
    ).resolves.toMatchResponse(200, user);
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

test('createAccessToken() and decodeAccessToken() interoperate with jose', async () => {
  const secret = 'interop-secret';
  const { token } = await createAccessToken({ uid: '42' }, '2', secret);
  const { payload } = await jwtVerify(token, new TextEncoder().encode(secret), {
    algorithms: ['HS256'],
  });

  expect(payload).toMatchObject({ uid: '42', v: '2' });

  const joseToken = await new SignJWT({ uid: '99', v: '1' })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setIssuedAt()
    .setNotBefore(Math.floor(Date.now() / 1000) - 5)
    .setExpirationTime('1h')
    .sign(new TextEncoder().encode(secret));

  await expect(
    decodeAccessToken(`  ${joseToken}  `, secret),
  ).resolves.toMatchObject({
    uid: '99',
    v: '1',
  });
});

test('decodeAccessToken() rejects malformed tokens, bad headers, and invalid time claims', async () => {
  const secret = 'test-secret';
  const signRaw = (header: unknown, payload: unknown) => {
    const encodedHeader = Buffer.from(JSON.stringify(header)).toString(
      'base64url',
    );
    const encodedPayload = Buffer.from(JSON.stringify(payload)).toString(
      'base64url',
    );
    const sig = crypto
      .createHmac('sha256', secret)
      .update(`${encodedHeader}.${encodedPayload}`)
      .digest('base64url');

    return `${encodedHeader}.${encodedPayload}.${sig}`;
  };

  await expect(decodeAccessToken('not.a.valid.jwt', secret)).rejects.toThrow(
    'Failed to decode auth token: Invalid Compact JWS',
  );

  await expect(
    decodeAccessToken('bad+char.payload.sig', secret),
  ).rejects.toThrow('Failed to decode auth token: Invalid Compact JWS');

  await expect(
    decodeAccessToken(signRaw(['HS256'], { uid: '1' }), secret),
  ).rejects.toThrow('Failed to decode auth token: JWT must be a JSON object');

  await expect(
    decodeAccessToken(signRaw({ alg: 'HS256' }, ['not-an-object']), secret),
  ).rejects.toThrow('Failed to decode auth token: JWT must be a JSON object');

  await expect(
    decodeAccessToken(signRaw({ alg: 'none' }, { uid: '1' }), secret),
  ).rejects.toThrow('Failed to decode auth token: unexpected "alg" value');

  await expect(
    decodeAccessToken(
      signRaw({ alg: 'HS256', crit: ['exp'] }, { uid: '1' }),
      secret,
    ),
  ).rejects.toThrow('Failed to decode auth token: unexpected "alg" value');

  const valid = signRaw({ alg: 'HS256' }, { uid: '1' });

  await expect(decodeAccessToken(valid.slice(0, -4), secret)).rejects.toThrow(
    'Failed to decode auth token: signature verification failed',
  );

  await expect(
    decodeAccessToken(signRaw({ alg: 'HS256' }, { exp: 'soon' }), secret),
  ).rejects.toThrow(
    'Failed to decode auth token: unexpected "exp" claim value',
  );

  await expect(
    decodeAccessToken(
      signRaw({ alg: 'HS256' }, { exp: Math.floor(Date.now() / 1000) - 10 }),
      secret,
    ),
  ).rejects.toThrow(
    'Failed to decode auth token: "exp" claim timestamp check failed',
  );

  await expect(
    decodeAccessToken(signRaw({ alg: 'HS256' }, { nbf: 'later' }), secret),
  ).rejects.toThrow(
    'Failed to decode auth token: unexpected "nbf" claim value',
  );

  await expect(
    decodeAccessToken(
      signRaw({ alg: 'HS256' }, { nbf: Math.floor(Date.now() / 1000) + 60 }),
      secret,
    ),
  ).rejects.toThrow(
    'Failed to decode auth token: "nbf" claim timestamp check failed',
  );

  await expect(decodeAccessToken(valid, secret)).resolves.toEqual({
    uid: '1',
  });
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
  const app = createRouter();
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

  await expect(response).toMatchResponse(200, { token: null });

  response = await client.get('/auth-header', {
    headers: {
      Authorization: 'RandomToken',
    },
  });

  await expect(response).toMatchResponse(200, { token: 'RandomToken' });

  response = await client.get('/auth-header', {
    headers: {
      Authorization: 'Bearer RandomToken',
    },
  });

  await expect(response).toMatchResponse(200, { token: 'RandomToken' });

  response = await client.get('/auth-header', {
    headers: {
      Authorization: 'Bearer   RandomToken',
    },
  });

  await expect(response).toMatchResponse(200, { token: 'RandomToken' });

  response = await client.get('/auth-header', {
    headers: {
      Authorization: 'Bearer',
    },
  });

  await expect(response).toMatchResponse(200, { token: null });

  response = await client.get('/auth-header', {
    headers: {
      Authorization: '   ',
    },
  });

  await expect(response).toMatchResponse(200, { token: null });

  response = await client.get('/auth-header', {
    headers: {
      Authorization: 'Invalid RandomToken',
    },
  });

  await expect(response).toMatchResponse(400);

  // Empty access_token cookie returns null
  const cookieApp = createRouter();
  cookieApp.use(before());
  cookieApp.get(
    '/cookie',
    route((req) => ({ token: extractAccessTokenFromRequest(req) })),
  );
  const cookieClient = await createTestClient(cookieApp);

  await expect(
    cookieClient.get('/cookie', { headers: { Cookie: 'access_token=' } }),
  ).resolves.toMatchResponse(200, { token: null });
});

test('auth rejects empty AUTH_JWT_SECRET', async () => {
  const auth = createAuth({
    getUserById: async (id) => ({ id }),
    filterUser: (u) => u,
    tokenStorage: new MemoryTokenStorage(),
    providers: [],
  });
  const token = await auth.createTemporaryToken({ id: '1' });

  const resetConfig = overrideConfig({ AUTH_JWT_SECRET: '' });
  try {
    await expect(createAccessToken({ uid: '1' })).rejects.toThrow(
      'AUTH_JWT_SECRET is not set',
    );
    await expect(decodeAccessToken('abc')).rejects.toThrow(
      'AUTH_JWT_SECRET is not set',
    );
    await expect(auth.createTemporaryToken({ id: '1' })).rejects.toThrow(
      'AUTH_JWT_SECRET is not set',
    );
    await expect(auth.verifyTemporaryToken(token, { id: '1' })).rejects.toThrow(
      'AUTH_JWT_SECRET is not set',
    );
  } finally {
    resetConfig();
  }
});

test('auth.assertConfig() makes start() fail without AUTH_JWT_SECRET', async () => {
  const auth = createAuth({
    getUserById: async (id) => ({ id }),
    filterUser: (u) => u,
    tokenStorage: new MemoryTokenStorage(),
    providers: [],
  });

  expect(() => auth.assertConfig()).not.toThrow();

  const resetConfig = overrideConfig({ AUTH_JWT_SECRET: '' });
  try {
    const server = impress({ onStart: () => auth.assertConfig() });

    await expect(server.start()).rejects.toThrow('AUTH_JWT_SECRET is not set');
  } finally {
    resetConfig();
  }
});

test('verifyTemporaryToken rejects same-length wrong signature', async () => {
  const auth = createAuth({
    getUserById: async (id) => ({ id }),
    filterUser: (u) => u,
    tokenStorage: new MemoryTokenStorage(),
    providers: [],
  });
  const token = await auth.createTemporaryToken({ id: '1' });
  const decoded = auth.decodeTemporaryToken(token);
  const badSig = `${decoded.signature[0] === 'A' ? 'B' : 'A'}${decoded.signature.slice(1)}`;
  const forged = Buffer.from(
    JSON.stringify({ payload: decoded.payload, signature: badSig }),
  ).toString('base64url');

  await expect(auth.verifyTemporaryToken(forged, { id: '1' })).rejects.toThrow(
    'Invalid signature',
  );
});

test('logout clears access_token cookie with HttpOnly and UTC epoch expiry', async () => {
  const tokenStorage = new MemoryTokenStorage();
  const user = { id: '1' };
  const auth = createAuth({
    getUserById: async () => user,
    filterUser: (u) => u,
    tokenStorage,
    providers: [],
  });
  const { token } = await auth.createSession(user);

  const app = createRouter();
  app.use(before({ auth }));
  app.use('/auth', auth.createRouter());
  app.use(after());
  app.use(errorHandler());

  const client = await createTestClient(app);
  const res = await client.post('/auth/logout', {
    headers: { Authorization: `Bearer ${token}` },
  });

  await expect(res).toMatchResponse(204);

  const setCookie = res.headers
    .getSetCookie()
    .find((c) => c.startsWith('access_token='))!;

  expect(setCookie).toContain('HttpOnly');
  expect(setCookie).toContain('Expires=Thu, 01 Jan 1970 00:00:00 GMT');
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

  const forge = (value: unknown) =>
    Buffer.from(JSON.stringify(value)).toString('base64url');

  for (const value of [
    null,
    [],
    'string',
    {},
    { payload: null, signature: 'x' },
    { payload: { uid: 1 }, signature: 'x' },
    { payload: { uid: '1' } },
    { payload: { uid: '1', purpose: 1 }, signature: 'x' },
    { payload: { uid: '1', purpose: null }, signature: 'x' },
  ]) {
    expect(() => auth.decodeTemporaryToken(forge(value))).toThrow(
      'Invalid token not created by createTemporaryToken',
    );
  }

  await expect(
    auth.verifyTemporaryToken(
      forge({ payload: { v: '1', uid: '1' }, signature: 'x' }),
      null,
      false,
    ),
  ).rejects.toThrow('Invalid signature');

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

test('a request made in the process for a logged-in request does not check the token again', async () => {
  const user = { id: crypto.randomUUID() };
  const getUserById = vi.fn(async () => user);
  const auth = createAuth({
    getUserById,
    filterUser: (u) => u,
    tokenStorage: new MemoryTokenStorage(),
    providers: [],
  });
  const { token, sessionId } = await auth.createSession(user);

  const app = createRouter();
  app.use(before({ auth }));
  app.get(
    '/me',
    auth.middleware(),
    route(() => ({
      id: auth.useCurrentUser()!.id,
      sessionId: auth.useSessionId(),
    })),
  );
  app.get(
    '/page',
    route(async () => {
      const response = await createAppFetch(app)('http://localhost/me');
      return response.json();
    }),
  );
  app.use(errorHandler());
  const fetch = createAppFetch(app);

  // The inner request sends no token, and runs as the user of the page.
  const page = await fetch('http://localhost/page', {
    headers: { Authorization: `Bearer ${token}` },
  });

  await expect(page.json()).resolves.toEqual({ id: user.id, sessionId });
  expect(getUserById).toHaveBeenCalledTimes(1);

  // With no user on the page, the inner request is checked as usual.
  const anonymous = await fetch('http://localhost/page');

  await expect(anonymous.json()).resolves.toEqual(
    expect.objectContaining({ status: 401 }),
  );
});

describe('the user is looked up while the session is read', () => {
  async function setup(
    getUserById: (id: string) => Promise<{ id: string }> = async (id) => ({
      id,
    }),
  ) {
    const tokenStorage = new MemoryTokenStorage();
    const auth = createAuth({
      getUserById,
      filterUser: (user) => user,
      tokenStorage,
      providers: [],
    });

    const app = createRouter();
    app.use(before());
    app.get(
      '/me',
      auth.middleware(),
      route(() => auth.useCurrentUser()),
    );
    app.get(
      '/maybe',
      auth.middleware(false),
      route(() => ({ id: auth.useCurrentUser()?.id ?? null })),
    );
    app.use(errorHandler({ onError: () => {} }));

    const fetch = createAppFetch(app);
    const get = (path: string, token: string) =>
      fetch(`http://localhost${path}`, {
        headers: {
          accept: 'application/json',
          authorization: `Bearer ${token}`,
        },
      });

    return { auth, tokenStorage, get };
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });

  test('the lookup does not wait for the session', async () => {
    const getUserById = vi.fn(async (id: string) => ({ id }));
    const { auth, tokenStorage, get } = await setup(getUserById);
    const { token, sessionId } = await auth.createSession({ id: '1' });

    // The session is not there before the lookup has started
    const read = tokenStorage.get.bind(tokenStorage);
    vi.spyOn(tokenStorage, 'get').mockImplementation(async (key) => {
      if (key === sessionId) {
        await vi.waitFor(() => expect(getUserById).toHaveBeenCalled());
      }
      return read(key);
    });

    const response = await get('/me', token);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ id: '1' });
    expect(getUserById).toHaveBeenCalledExactlyOnceWith('1');
  });

  test('a user that is found does not log in with an ended session', async () => {
    const { auth, get } = await setup();
    const removed = await auth.createSession({ id: '1' });
    const ended = await auth.createSession({ id: '2' });
    await auth.endSession('1', removed.sessionId);
    await auth.endSessions('2');

    for (const { token } of [removed, ended]) {
      const response = await get('/maybe', token);

      await expect(response.json()).resolves.toEqual({ id: null });
      expect((await get('/me', token)).status).toBe(401);
    }
  });

  test('a token with a bad signature gives no lookup', async () => {
    const getUserById = vi.fn(async (id: string) => ({ id }));
    const { auth, get } = await setup(getUserById);
    const { sessionId } = await auth.createSession({ id: '1' });
    const { token: forged } = await createAccessToken(
      { uid: '1', sid: sessionId },
      '1',
      'another secret',
    );

    expect((await get('/me', forged)).status).toBe(401);
    expect(getUserById).not.toHaveBeenCalled();
  });

  test('a failed lookup does not hide what is wrong with the session', async () => {
    // Not vi.fn(): it handles the promises it returns
    const { auth, tokenStorage, get } = await setup(async () => {
      throw new Error('database is down');
    });
    const { token: gone } = await createAccessToken({ uid: '1', sid: 'gone' });
    const { token: live } = await auth.createSession({ id: '1' });
    const error = vi.spyOn(getLogger('auth'), 'error').mockReturnValue();

    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    onTestFinished(() => {
      process.off('unhandledRejection', unhandled);
    });

    expect((await get('/me', gone)).status).toBe(401);
    expect((await get('/me', 'not-a-token')).status).toBe(401);
    expect((await get('/maybe', gone)).status).toBe(200);
    expect(error).not.toHaveBeenCalled();

    tokenStorage.get = async () => {
      throw new Error('storage is down');
    };

    expect((await get('/me', live)).status).toBe(500);
    expect(error).toHaveBeenCalledExactlyOnceWith(new Error('storage is down'));

    // Node reports unhandled rejections after the microtasks have run
    await new Promise((resolve) => setImmediate(resolve));

    expect(unhandled).not.toHaveBeenCalled();
  });
});

describe('auth failures are logged', () => {
  async function setup(
    getUserById: (id: string) => Promise<{ id: string }> = async (id) => ({
      id,
    }),
  ) {
    const tokenStorage = new MemoryTokenStorage();
    const auth = createAuth({
      getUserById,
      filterUser: (user) => user,
      tokenStorage,
      providers: [],
    });
    const app = createRouter();
    app.use(before({ auth }));
    app.get(
      '/authenticated',
      auth.middleware(),
      route(() => 200),
    );
    app.get(
      '/protected',
      auth.protect((user) => {
        if (user.id === 'broken') {
          throw new Error('permission check failed');
        }
        return user.id === 'admin';
      }),
      route(() => 200),
    );
    app.use(after());
    app.use(errorHandler({ onError: () => {} }));

    const logger = getLogger('auth');
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(logger, 'error').mockImplementation(() => {});
    const fetch = createAppFetch(app);
    const get = async (path: string, token?: string) =>
      (
        await fetch(`http://localhost${path}`, {
          headers: {
            accept: 'application/json',
            ...(token ? { authorization: `Bearer ${token}` } : {}),
          },
        })
      ).status;

    return { auth, tokenStorage, warn, error, get };
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });

  test('401 from the auth middleware is a warning', async () => {
    const { warn, error, get } = await setup();
    const { token } = await createAccessToken({ uid: '1' });

    await expect(get('/authenticated', token)).resolves.toBe(401);
    expect(warn).toHaveBeenCalledWith(
      'authentication failed: session token expired',
    );
    expect(error).not.toHaveBeenCalled();
  });

  test.each([
    ['throws DoesNotExistError', new DoesNotExistError('User 1 not found')],
    ['returns nothing', undefined],
  ])(
    '401 for a user that is gone is a warning: getUserById %s',
    async (_, thrown) => {
      const { auth, warn, error, get } = await setup(async () => {
        if (thrown) {
          throw thrown;
        }
        return undefined as unknown as { id: string };
      });
      const { token } = await auth.createSession({ id: '1' });

      await expect(get('/authenticated', token)).resolves.toBe(401);
      expect(warn).toHaveBeenCalledWith(
        'authentication failed: User not found',
      );
      expect(error).not.toHaveBeenCalled();
    },
  );

  test('a getUserById that fails is an error, with the cause', async () => {
    const lookupError = new Error('database unavailable');
    const { auth, warn, error, get } = await setup(async () => {
      throw lookupError;
    });
    const { token } = await auth.createSession({ id: '1' });

    await expect(get('/authenticated', token)).resolves.toBe(401);
    expect(error).toHaveBeenCalledWith(
      lookupError,
      'could not get the user of the session',
    );
    expect(warn).toHaveBeenCalledWith(
      'authentication failed: Could not get the user',
    );
  });

  test('401 and 403 from protect() are warnings', async () => {
    const { auth, warn, error, get } = await setup();
    const { token } = await auth.createSession({ id: 'user' });

    await expect(get('/protected')).resolves.toBe(401);
    expect(warn).toHaveBeenCalledWith(
      'authorization failed: User not logged in',
    );
    await expect(get('/protected', token)).resolves.toBe(403);
    expect(warn).toHaveBeenCalledWith(
      'authorization failed: Permission denied',
    );
    expect(error).not.toHaveBeenCalled();
  });

  test('other errors are still errors', async () => {
    const { auth, tokenStorage, warn, error, get } = await setup();
    const { token } = await auth.createSession({ id: 'broken' });

    await expect(get('/protected', token)).resolves.toBe(500);
    expect(error).toHaveBeenCalledWith(new Error('permission check failed'));

    error.mockClear();
    vi.spyOn(tokenStorage, 'get').mockRejectedValue(
      new Error('storage unavailable'),
    );

    await expect(get('/authenticated', token)).resolves.toBe(500);
    expect(error).toHaveBeenCalledWith(new Error('storage unavailable'));
    expect(warn).not.toHaveBeenCalled();
  });
});

describe('redirect to the login page', () => {
  async function setup(loginUrl?: string) {
    const auth = createAuth({
      loginUrl,
      getUserById: async (id) => ({ id }),
      filterUser: (user) => user,
      tokenStorage: new MemoryTokenStorage(),
      providers: [],
    });

    const pages = createRouter();
    pages.use('/protected', auth.protect());
    pages.use('/authenticated', auth.middleware());
    pages.use(
      '/admin',
      auth.protect(() => false),
    );

    const app = createRouter();
    app.use(before({ auth, csrf: false }));
    app.use('/pages', pages);
    app.use(after());
    app.use(errorHandler());

    const fetch = createAppFetch(app);
    const open = async (
      path: string,
      { method, token }: { method?: string; token?: string } = {},
    ) => {
      const response = await fetch(`http://localhost${path}`, {
        method,
        redirect: 'manual',
        headers: {
          accept: 'text/html',
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
      });

      expect(response.status).toBe(302);

      return response.headers.get('location');
    };

    return { auth, open };
  }

  test.each(['protected', 'authenticated'])(
    '%s page: next is the full path of the page',
    async (page) => {
      const { open } = await setup('/login?lang=no');

      await expect(open(`/pages/${page}/12?a=b&c=d`)).resolves.toBe(
        `/login?lang=no&next=%2Fpages%2F${page}%2F12%3Fa%3Db%26c%3Dd`,
      );
    },
  );

  test('the default login page is /', async () => {
    const { open } = await setup();

    await expect(open('/pages/protected')).resolves.toBe(
      '/?next=%2Fpages%2Fprotected',
    );
  });

  test('a HEAD request has next, and a form post has not', async () => {
    const { open } = await setup('/login');

    await expect(open('/pages/protected', { method: 'HEAD' })).resolves.toBe(
      '/login?next=%2Fpages%2Fprotected',
    );
    await expect(open('/pages/protected', { method: 'POST' })).resolves.toBe(
      '/login',
    );
  });

  test.each([
    [
      '/login',
      '/login?next=%2Fbookings%3Fa%3Db',
      '/login?next=%2Fbookings%3Fa%3Db',
    ],
    ['/login?lang=no', '/login', '/login?lang=no'],
    ['https://app.example/login', '/login', 'https://app.example/login'],
    [undefined, '/?next=%2Fbookings', '/?next=%2Fbookings'],
    ['/login', '/other?next=%2Fa', '/login?next=%2Fother%3Fnext%3D%252Fa'],
  ])(
    'loginUrl %s: a rejected cookie on %s goes to %s',
    async (loginUrl, path, expected) => {
      const { auth, open } = await setup(loginUrl);
      const { token } = await auth.createSession({ id: '1' });
      auth.setSessionTokenVersion('2');

      await expect(open(path, { token })).resolves.toBe(expected);
    },
  );

  test('no next for a user who is logged in, but has no access', async () => {
    const { auth, open } = await setup('/login');
    const { token } = await auth.createSession({ id: '1' });

    await expect(open('/pages/admin', { token })).resolves.toBe('/login');
  });
});
