import { DoesNotExistError } from '@devmoods/postgres';
import express from 'express';

import {
  EmailAndPasswordAuthProvider,
  RedisTokenStorage,
  createAuth,
  hashPassword,
} from '../../auth.js';
import { errorHandler } from '../../errors.js';
import { after, before, route } from '../../middleware.js';
import { createRedis } from '../../redis.js';
import { createTestClient } from '../../vitest/index.js';

test.each(['application/json', 'text/html'])(
  'auth/emailAndPassword',
  { timeout: 10000 },
  async (accept) => {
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
        password: await hashPassword('12345678'),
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

    const lookedUpUserIds: string[] = [];
    async function getUserById(id: string) {
      lookedUpUserIds.push(id);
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
        Accept: accept,
      },
    });

    const anotherClient = await client.duplicate();

    await expect(auth.createTemporaryToken({} as User)).rejects.toThrow();

    // Cannot access /auth/me without being logged in
    await expect(client.get('/auth/me')).resolves.toMatchResponse(
      accept === 'application/json' ? 401 : 302,
      accept === 'application/json'
        ? expect.objectContaining({})
        : expect.stringContaining('Found'),
    );

    // Cannot login without providing email and password
    await expect(
      client.post('/auth/login', {
        body: JSON.stringify({}),
      }),
    ).resolves.toMatchResponse(400, expect.any(Object));

    // Verify email
    await expect(
      client.post('/auth/verify-email-request', {
        body: JSON.stringify({
          email: 'u1@example.com',
        }),
      }),
    ).resolves.toMatchResponse(202, expect.objectContaining({}));

    // Don't leak information about the existence of the email address
    await expect(
      client.post('/auth/verify-email-request', {
        body: JSON.stringify({
          email: 'xxx@example.com',
        }),
      }),
    ).resolves.toMatchResponse(202, expect.objectContaining({}));

    expect(onEmailVerificationRequest).toHaveBeenCalledWith(
      users.get('u1@example.com'),
      expect.any(String),
    );

    const emailVerificationToken = onEmailVerificationRequest.mock.calls[0][1];

    await expect(
      client.post('/auth/verify-email', {
        body: JSON.stringify({
          email: 'u2@example.com',
          token: emailVerificationToken,
        }),
      }),
    ).resolves.toMatchResponse(
      401,
      expect.objectContaining({ detail: 'Invalid token' }),
    );

    await expect(
      client.post('/auth/verify-email', {
        body: JSON.stringify({
          email: 'u1@example.com',
          token: emailVerificationToken,
        }),
      }),
    ).resolves.toMatchResponse(200);

    // Try to re-use token, this should not be possible
    await expect(
      client.post('/auth/verify-email', {
        body: JSON.stringify({
          email: 'u1@example.com',
          token: emailVerificationToken,
        }),
      }),
    ).resolves.toMatchResponse(
      401,
      expect.objectContaining({ detail: 'Invalid token' }),
    );

    // Unknown email or anonymous token must return 401 without leaking user existence
    const anonVerifyToken = await auth.createTemporaryToken(null);
    await expect(
      client.post('/auth/verify-email', {
        body: JSON.stringify({
          email: 'does-not-exist@example.com',
          token: anonVerifyToken,
        }),
      }),
    ).resolves.toMatchResponse(
      401,
      expect.objectContaining({ detail: 'Invalid token' }),
    );
    const validEmailToken = await auth.createTemporaryToken(
      users.get('u1@example.com')!,
      { purpose: 'verify-email' },
    );
    await expect(
      client.post('/auth/verify-email', {
        body: JSON.stringify({
          email: 'does-not-exist@example.com',
          token: validEmailToken,
        }),
      }),
    ).resolves.toMatchResponse(
      401,
      expect.objectContaining({ detail: 'Invalid token' }),
    );

    expect(onEmailVerified).toHaveBeenCalledWith(users.get('u1@example.com'));

    await expect(
      client.post('/auth/login', {
        body: JSON.stringify({
          email: 'invalid@example.com',
          password: '12345678',
        }),
      }),
    ).resolves.toMatchResponse(
      401,
      expect.objectContaining({
        detail: 'Invalid email or password',
      }),
    );

    const loginResponse = await client.post<{ token: string }>('/auth/login', {
      body: JSON.stringify({
        email: 'u1@example.com',
        password: '12345678',
      }),
    });

    await expect(loginResponse).toMatchResponse(
      201,
      expect.objectContaining({ token: expect.any(String) }),
    );

    const token = loginResponse.jsonData!.token;

    await expect(
      anotherClient.post('/auth/token/refresh'),
    ).resolves.toMatchResponse(200, {
      token: null,
      user: null,
    });

    const refreshResponse = await anotherClient.post<{ token: string }>(
      '/auth/token/refresh',
      {
        headers: {
          Authorization: `Bearer ${token}`,
        },
      },
    );

    await expect(refreshResponse).toMatchResponse(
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

    const refreshedToken = refreshResponse.jsonData!.token;
    expect(refreshedToken).not.toEqual(token);

    await expect(
      anotherClient.get('/auth/me', {
        headers: {
          Authorization: `Bearer ${refreshedToken}`,
        },
      }),
    ).resolves.toMatchResponse(
      200,
      expect.objectContaining({
        id: '1',
        email: 'u1@example.com',
        permissions: ['test'],
      }),
    );

    await expect(
      anotherClient.get('/admin', {
        headers: {
          Authorization: `Bearer ${refreshedToken}`,
        },
      }),
    ).resolves.toMatchResponse(
      accept === 'application/json' ? 403 : 302,
      accept === 'application/json'
        ? expect.objectContaining({ detail: 'Permission denied' })
        : expect.stringContaining('Found'),
    );

    await expect(
      anotherClient.get('/auth/me', {
        headers: {
          Authorization: `${refreshedToken}`,
        },
      }),
    ).resolves.toMatchResponse(
      200,
      expect.objectContaining({
        id: '1',
        email: 'u1@example.com',
        permissions: ['test'],
      }),
    );

    await expect(
      anotherClient.get('/auth/me', {
        headers: {
          Accept: 'application/json',
          Cookie: `access_token=${refreshedToken}`,
        },
      }),
    ).resolves.toMatchResponse(
      200,
      expect.objectContaining({
        id: '1',
        email: 'u1@example.com',
        permissions: ['test'],
      }),
    );

    await expect(
      anotherClient.get('/test', {
        headers: {
          Authorization: `Bearer ${refreshedToken}`,
        },
      }),
    ).resolves.toMatchResponse(
      200,
      expect.objectContaining({ loggedIn: true }),
    );

    await expect(
      anotherClient.get('/test', {
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer very invalid token`,
        },
      }),
    ).resolves.toMatchResponse(
      200,
      expect.objectContaining({ loggedIn: false }),
    );

    await expect(
      anotherClient.get('/test-2', {
        headers: {
          Authorization: `Bearer ${refreshedToken}`,
        },
      }),
    ).resolves.toMatchResponse(
      200,
      expect.objectContaining({ loggedIn: true }),
    );

    // The old token belongs to the same session, so it still works
    await expect(
      anotherClient.get('/auth/me', {
        headers: {
          Authorization: `Bearer ${token}`,
        },
      }),
    ).resolves.toMatchResponse(200, expect.objectContaining({ id: '1' }));

    await expect(
      anotherClient.post('/auth/reset', {
        body: JSON.stringify({ email: 'invalid@example.com' }),
        headers: {
          Accept: 'application/json',
        },
      }),
    ).resolves.toMatchResponse(202, expect.objectContaining({}));

    await expect(
      anotherClient.post('/auth/reset', {
        body: JSON.stringify({ email: 'invalid@example.com' }),
        headers: {
          Accept: 'application/json',
        },
      }),
    ).resolves.toMatchResponse(202, expect.objectContaining({}));

    await expect(
      anotherClient.post('/auth/reset', {
        body: JSON.stringify({ email: 'invalid@example.com' }),
      }),
    ).resolves.toMatchResponse(202, expect.objectContaining({}));

    await expect(
      anotherClient.post('/auth/reset', {
        body: JSON.stringify({ email: 'invalid@example.com' }),
        headers: {
          Accept: 'application/json',
        },
      }),
    ).resolves.toMatchResponse(202, expect.objectContaining({}));

    await expect(
      anotherClient.post('/auth/reset', {
        body: JSON.stringify({ email: 'invalid@example.com' }),
      }),
    ).resolves.toMatchResponse(202, expect.objectContaining({}));

    await expect(
      anotherClient.post('/auth/reset', {
        body: JSON.stringify({ email: 'u1@example.com' }),
        headers: {
          Accept: 'application/json',
        },
      }),
    ).resolves.toMatchResponse(202, expect.objectContaining({}));

    expect(onPasswordResetRequest).toHaveBeenCalledWith(
      users.get('u1@example.com'),
      expect.any(String),
    );

    const passwordResetToken = onPasswordResetRequest.mock.calls[0][1];
    expect(passwordResetToken).toEqual(expect.any(String));

    // TODO: Remove
    await expect(
      anotherClient.get(
        '/auth/reset/b1e5aef252116c3696f16239be12ef5c81753ebce602b4c1c60711d2d62c60771231',
        {
          headers: {
            Accept: 'application/json',
          },
        },
      ),
    ).resolves.toMatchResponse(200, expect.objectContaining({}));

    await expect(
      anotherClient.get(`/auth/reset/${passwordResetToken}`, {
        headers: {
          Accept: 'application/json',
        },
      }),
    ).resolves.toMatchResponse(200, expect.objectContaining({}));

    await expect(
      anotherClient.post('/auth/change-password', {
        body: JSON.stringify({
          password: '87654321',
          token: passwordResetToken,
        }),
        headers: {
          Accept: 'application/json',
        },
      }),
    ).resolves.toMatchResponse(200, expect.objectContaining({}));

    expect(onPasswordChanged).toHaveBeenCalledWith(
      users.get('u1@example.com'),
      expect.any(String),
      {
        ip: expect.any(String),
        userAgent: expect.any(String),
      },
    );

    await expect(
      anotherClient.post('/auth/change-password', {
        body: JSON.stringify({
          password: '87654321',
          token: passwordResetToken,
        }),
        headers: {
          Accept: 'application/json',
        },
      }),
    ).resolves.toMatchResponse(
      401,
      expect.objectContaining({ detail: 'Invalid token' }),
    );

    const forge = (value: unknown) =>
      Buffer.from(JSON.stringify(value)).toString('base64url');
    const anonymousToken = await auth.createTemporaryToken(null);
    const anonymousClient = await createTestClient(app);
    lookedUpUserIds.length = 0;

    for (const forgedToken of [
      forge({ payload: { uid: '1' }, signature: 'x' }),
      forge({ payload: { uid: '999' }, signature: 'x' }),
      forge(null),
      forge([1, 2, 3]),
      forge({ payload: null, signature: 'x' }),
      forge({ payload: { uid: 1 }, signature: 'x' }),
      anonymousToken,
    ]) {
      await expect(
        anonymousClient.post('/auth/change-password', {
          body: JSON.stringify({ password: '87654321', token: forgedToken }),
          headers: {
            Accept: 'application/json',
          },
        }),
      ).resolves.toMatchResponse(
        401,
        expect.objectContaining({ detail: 'Invalid token' }),
      );
    }
    expect(lookedUpUserIds).toEqual([]);

    const logoutResponse = await anotherClient.post('/auth/logout', {
      headers: {
        Authorization: `Bearer ${refreshedToken}`,
      },
    });

    // A form post is sent to the login page, other clients get no page
    const [logoutStatus, logoutLocation] =
      accept === 'text/html' ? [302, '/'] : [204, null];

    await expect(logoutResponse).toMatchResponse(logoutStatus);
    expect(logoutResponse.headers.get('location')).toEqual(logoutLocation);
    expect(logoutResponse.headers.get('set-cookie')?.[0]).toEqual(
      expect.any(String),
    );

    await expect(anotherClient.post('/auth/logout')).resolves.toMatchResponse(
      logoutStatus,
    );

    // fetch() in browsers
    await expect(
      anotherClient.post('/auth/logout', { headers: { Accept: '*/*' } }),
    ).resolves.toMatchResponse(204);

    await expect(
      anotherClient.get('/auth/me', {
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${refreshedToken}`,
        },
      }),
    ).resolves.toMatchResponse(401, expect.objectContaining({}));
  },
);

test('POST /reset applies jitter on both existing and unknown emails', async () => {
  const { createRouter } = await import('../../router.js');
  const jitter = vi.fn().mockResolvedValue(undefined);
  const provider = EmailAndPasswordAuthProvider({
    async login(email) {
      if (email === 'exists@example.com') {
        return { id: '1', email };
      }
      throw new DoesNotExistError('not found');
    },
    onPasswordResetRequest: vi.fn(),
  });

  const router = createRouter();
  provider.setupRoutes(router, {
    filterUser: (u) => u,
    tokenStorage: null as any,
    setCurrentUser: vi.fn(),
    createTemporaryToken: vi.fn().mockResolvedValue('tok'),
    verifyTemporaryToken: vi.fn(),
    decodeTemporaryToken: vi.fn(),
    createOtp: vi.fn(),
    verifyOtp: vi.fn(),
    middleware: () => (_req, _res, next) => next(),
    login: vi.fn(),
    endSessions: vi.fn(),
    getUserById: vi.fn(),
    jitter,
  });

  const app = express();
  app.use(before());
  app.use('/auth', router.getRouter());
  app.use(errorHandler());

  const client = await createTestClient(app);
  await expect(
    client.post('/auth/reset', {
      body: JSON.stringify({ email: 'exists@example.com' }),
    }),
  ).resolves.toMatchResponse(202);
  await expect(
    client.post('/auth/reset', {
      body: JSON.stringify({ email: 'missing@example.com' }),
    }),
  ).resolves.toMatchResponse(202);

  expect(jitter).toHaveBeenCalledTimes(2);
});
