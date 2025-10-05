import * as crypto from 'node:crypto';

import express, { type Request } from 'express';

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
import { delay } from '../utils.js';
import { jsonSchema } from '../validate.js';
import { createTestClient } from '../vitest/index.js';

test.each(['application/json', 'text/html'])(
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
              return context.login(req as Request, res, user);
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

    // Test OTP generation
    const otp = await auth.createOtp(user);
    expect(otp).toEqual(expect.stringMatching(/^\d{6}$/));

    await expect(auth.verifyOtp(otp, user, false)).resolves.toEqual(user.id);
    await expect(auth.verifyOtp(otp, { id: '2' }, false)).rejects.toThrow(
      'Invalid OTP',
    );
    await expect(auth.verifyOtp('123456', user)).rejects.toThrow('Invalid OTP');

    // Test temporary token generation
    const temporaryToken = await auth.createTemporaryToken(user);
    expect(temporaryToken).toEqual(expect.stringMatching(/^[a-zA-Z0-9_-]+$/));

    await expect(
      auth.verifyTemporaryToken(temporaryToken, user, false),
    ).resolves.toEqual(user.id);

    await expect(
      auth.verifyTemporaryToken(temporaryToken, { id: '2' }, false),
    ).rejects.toThrow('Invalid user 2');

    await expect(
      auth.verifyTemporaryToken('gdsgs', user, false),
    ).rejects.toThrow('Invalid token');

    await tokenStorage.set(temporaryToken, '2', 1000);
    await expect(
      auth.verifyTemporaryToken(temporaryToken, user, false),
    ).rejects.toThrow('Invalid user 1');

    await expect(client.get('/admin')).resolves.toMatchResponse(
      accept === 'application/json' ? 401 : 302,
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
      accept === 'application/json' ? 401 : 302,
      accept === 'application/json'
        ? expect.objectContaining({
            detail: 'Invalid token: Invalid token version',
          })
        : expect.stringContaining('Found'),
    );

    await client.post('/auth/login', { body: JSON.stringify({ id: user.id }) });
    await expect(client.get('/auth/me')).resolves.toMatchResponse(200, {
      id: user.id,
    });

    // User was deleted
    users.clear();
    await expect(client.get('/auth/me')).resolves.toMatchResponse(
      accept === 'application/json' ? 401 : 302,
    );

    await redis.close();
  },
);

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

test('auth.createOtp', async () => {
  const auth = createAuth({
    getUserById: async (id) => ({ id }),
    filterUser: (u) => u,
    tokenStorage: new MemoryTokenStorage(),
    providers: [],
  });

  const user = { id: '1' };
  const otp = await auth.createOtp(user);
  expect(otp).toEqual(expect.stringMatching(/^\d{6}$/));

  await expect(auth.verifyOtp(otp, user, false)).resolves.toEqual(user.id);
  await expect(auth.verifyOtp(otp, { id: '2' }, false)).rejects.toThrow(
    'Invalid OTP',
  );
  await expect(auth.verifyOtp('123456', user)).rejects.toThrow('Invalid OTP');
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

  await expect(
    auth.verifyTemporaryToken(temporaryToken, { id: '2' }, false),
  ).rejects.toThrow('Invalid user 2');

  await expect(auth.verifyTemporaryToken('gdsgs', user, false)).rejects.toThrow(
    'Invalid token',
  );

  await tokenStorage.set(temporaryToken, '2', 100);
  await expect(
    auth.verifyTemporaryToken(temporaryToken, user, false),
  ).rejects.toThrow('Invalid user 1');

  await delay(100);
  await expect(
    auth.verifyTemporaryToken(temporaryToken, user, false),
  ).rejects.toThrow('Invalid token not found');

  await tokenStorage.set(temporaryToken, '1', 1000);
  await expect(
    auth.verifyTemporaryToken(temporaryToken, user),
  ).resolves.toEqual(user.id);
});
