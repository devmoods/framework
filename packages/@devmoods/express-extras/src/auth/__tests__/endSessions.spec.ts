import * as crypto from 'node:crypto';

import {
  EmailAndPasswordAuthProvider,
  MemoryTokenStorage,
  RedisTokenStorage,
  createAccessToken,
  createAuth,
  hashPassword,
  type TokenStorage,
} from '../../auth.js';
import { errorHandler } from '../../errors.js';
import { impress } from '../../listen.js';
import { after, before } from '../../middleware.js';
import { createRedis } from '../../redis.js';
import { createTestClient } from '../../vitest/index.js';

interface User {
  id: string;
  email: string;
  password: string;
}

const sha256 = (value: string) =>
  crypto.createHash('sha256').update(value).digest('hex');

const bearer = (value: string) => ({
  headers: { Authorization: `Bearer ${value}` },
});

describe.each(['redis', 'memory'])('end sessions (%s storage)', (kind) => {
  let close = async () => {};
  let tokenStorage: TokenStorage;
  let users: User[];

  beforeEach(async () => {
    if (kind === 'redis') {
      const redis = createRedis();
      await redis.connect();
      close = async () => void (await redis.close());
      tokenStorage = new RedisTokenStorage(redis, crypto.randomUUID());
    } else {
      tokenStorage = new MemoryTokenStorage();
    }

    const password = await hashPassword('12345678');
    users = ['1', '2'].map((id) => ({
      id,
      email: `u${id}@example.com`,
      password,
    }));
  });

  afterEach(() => close());

  const setup = async (endSessionsOnPasswordChange?: boolean) => {
    const auth = createAuth<User>({
      getUserById: async (id) => users.find((user) => user.id === id)!,
      filterUser: ({ id }) => ({ id }),
      tokenStorage,
      providers: [
        EmailAndPasswordAuthProvider({
          async login(email, verifyPassword) {
            const user = users.find((u) => u.email === email)!;
            await verifyPassword(user.password);
            return user;
          },
          async onPasswordChanged(user, newPassword) {
            user.password = newPassword;
          },
          endSessionsOnPasswordChange,
        }),
      ],
    });

    const app = impress();
    app.use(before({ auth }));
    app.use('/auth', auth.createRouter());
    app.use(after());
    app.use(errorHandler());

    const login = async (user: User, password = '12345678') => {
      const client = await createTestClient(app);
      const response = await client.post<{ token: string }>('/auth/login', {
        body: JSON.stringify({ email: user.email, password }),
      });
      return { client, response, token: response.jsonData?.token as string };
    };

    const changePassword = async (user: User, password: string) => {
      const client = await createTestClient(app);
      return client.post('/auth/change-password', {
        body: JSON.stringify({
          token: await auth.createTemporaryToken(user),
          password,
        }),
      });
    };

    return { auth, app, login, changePassword };
  };

  test('a password change ends all sessions of the user', async () => {
    const { auth, app, login, changePassword } = await setup();
    const [user, otherUser] = users;

    // Sessions of all kinds: cookie, bearer, createSession() and a token
    // without a session id from before sessions got their own id.
    const cookie = await login(user);
    const { token } = await login(user);
    const { token: createdToken } = await auth.createSession(user);
    const { token: legacyToken, expiresIn } = await createAccessToken({
      uid: user.id,
    });
    await tokenStorage.set(sha256(legacyToken), user.id, expiresIn);

    const other = await login(otherUser);
    const otherTemporaryToken = await auth.createTemporaryToken(otherUser);
    const otherOtp = await auth.createOtp(otherUser);
    const temporaryToken = await auth.createTemporaryToken(user);
    const otp = await auth.createOtp(user);

    const client = await createTestClient(app);

    for (const value of [token, createdToken, legacyToken]) {
      await expect(
        client.get('/auth/me', bearer(value)),
      ).resolves.toMatchResponse(200, { id: user.id });
    }

    await expect(cookie.client.get('/auth/me')).resolves.toMatchResponse(200);

    await expect(changePassword(user, '87654321')).resolves.toMatchResponse(
      200,
    );

    await expect(cookie.client.get('/auth/me')).resolves.toMatchResponse(401);
    await expect(
      client.get('/auth/me', bearer(token)),
    ).resolves.toMatchResponse(401);

    for (const value of [createdToken, legacyToken]) {
      await expect(
        client.post('/auth/token/refresh', bearer(value)),
      ).resolves.toMatchResponse(200, { token: null, user: null });
      // The session is gone from the storage after the first try
      await expect(
        client.get('/auth/me', bearer(value)),
      ).resolves.toMatchResponse(401);
    }

    await expect(
      cookie.client.post('/auth/token/refresh'),
    ).resolves.toMatchResponse(200, { token: null, user: null });

    // Nothing of the other user is touched
    await expect(other.client.get('/auth/me')).resolves.toMatchResponse(200, {
      id: otherUser.id,
    });
    await expect(
      other.client.post('/auth/token/refresh'),
    ).resolves.toMatchResponse(200, {
      token: expect.any(String),
      user: { id: otherUser.id },
    });
    await expect(
      auth.verifyTemporaryToken(otherTemporaryToken, otherUser),
    ).resolves.toBe(otherUser.id);
    await expect(
      auth.verifyOtp(otherOtp.challengeId, otherOtp.otp, otherUser),
    ).resolves.toBe(otherUser.id);

    // Only sessions end, not the temporary tokens and OTPs of the user
    await expect(auth.verifyTemporaryToken(temporaryToken, user)).resolves.toBe(
      user.id,
    );
    await expect(auth.verifyOtp(otp.challengeId, otp.otp, user)).resolves.toBe(
      user.id,
    );

    // The old password is dead, the new one gives a session that works
    await expect((await login(user)).response).toMatchResponse(401);

    const fresh = await login(user, '87654321');

    await expect(fresh.response).toMatchResponse(201);
    await expect(fresh.client.get('/auth/me')).resolves.toMatchResponse(200, {
      id: user.id,
    });
    await expect(
      client.post('/auth/token/refresh', bearer(fresh.token)),
    ).resolves.toMatchResponse(200, {
      token: expect.any(String),
      user: { id: user.id },
    });

    const created = await auth.createSession(user);

    await expect(
      client.get('/auth/me', bearer(created.token)),
    ).resolves.toMatchResponse(200, { id: user.id });

    // A second change ends the sessions started after the first one
    await expect(changePassword(user, '11223344')).resolves.toMatchResponse(
      200,
    );
    await expect(fresh.client.get('/auth/me')).resolves.toMatchResponse(401);
    await expect(
      client.get('/auth/me', bearer(created.token)),
    ).resolves.toMatchResponse(401);
  });

  test('sessions are kept on a bad token, but end when the hook throws', async () => {
    const { login, changePassword } = await setup();
    const [user] = users;
    const session = await login(user);

    const client = await session.client.duplicate();

    await expect(
      client.post('/auth/change-password', {
        body: JSON.stringify({ token: 'not-a-token', password: '87654321' }),
      }),
    ).resolves.toMatchResponse(401);
    await expect(session.client.get('/auth/me')).resolves.toMatchResponse(200);

    vi.spyOn(user, 'password', 'set').mockImplementation(() => {
      throw new Error('db is down');
    });

    await expect(changePassword(user, '87654321')).resolves.toMatchResponse(
      500,
    );
    // The hook may have saved the password before it failed
    await expect(session.client.get('/auth/me')).resolves.toMatchResponse(401);
  });

  test('a storage that answers undefined for a missing key works', async () => {
    const { login } = await setup();
    const [user] = users;
    const session = await login(user);

    const get = tokenStorage.get.bind(tokenStorage);
    vi.spyOn(tokenStorage, 'get').mockImplementation(
      async (key) => ((await get(key)) ?? undefined) as unknown as null,
    );

    await expect(session.client.get('/auth/me')).resolves.toMatchResponse(200);
  });

  test('the session and the session epoch are read at the same time', async () => {
    const { auth, app } = await setup();
    const [user] = users;
    const { token } = await auth.createSession(user);

    let reading = 0;
    let mostAtOnce = 0;
    const get = tokenStorage.get.bind(tokenStorage);
    vi.spyOn(tokenStorage, 'get').mockImplementation(async (key) => {
      reading++;
      mostAtOnce = Math.max(mostAtOnce, reading);
      try {
        return await get(key);
      } finally {
        reading--;
      }
    });

    const client = await createTestClient(app);

    await expect(
      client.get('/auth/me', bearer(token)),
    ).resolves.toMatchResponse(200, { id: user.id });
    expect(mostAtOnce).toBe(2);
  });

  test('a failed session epoch read does not hide a missing session', async () => {
    const { auth, app } = await setup();
    const [user] = users;
    const { token } = await createAccessToken({ uid: user.id, sid: 'gone' });
    const { token: liveToken } = await auth.createSession(user);

    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    onTestFinished(() => {
      process.off('unhandledRejection', unhandled);
    });

    // Not vi.spyOn(): it handles the promises it returns.
    const keys: string[] = [];
    const get = tokenStorage.get.bind(tokenStorage);
    tokenStorage.get = async (key) => {
      keys.push(key);
      if (key.startsWith('session-epoch:')) {
        throw new Error('storage is down');
      }
      return get(key);
    };

    const client = await createTestClient(app);

    await expect(
      client.get('/auth/me', bearer(token)),
    ).resolves.toMatchResponse(401);
    await expect(
      client.get('/auth/me', bearer('not-a-token')),
    ).resolves.toMatchResponse(401);
    // A token that does not decode can not be valid, so no epoch is read
    expect(keys).not.toContain('session-epoch:undefined');
    // With a live session the failed read is an error, as it was before
    await expect(
      client.get('/auth/me', bearer(liveToken)),
    ).resolves.toMatchResponse(500);

    // Node reports unhandled rejections after the microtasks have run
    await new Promise((resolve) => setImmediate(resolve));

    expect(unhandled).not.toHaveBeenCalled();
  });

  test('endSessionsOnPasswordChange: false keeps the sessions', async () => {
    const { login, changePassword } = await setup(false);
    const [user] = users;
    const session = await login(user);

    await expect(changePassword(user, '87654321')).resolves.toMatchResponse(
      200,
    );
    await expect(session.client.get('/auth/me')).resolves.toMatchResponse(200);
  });

  test('auth.endSessions() ends the sessions of one user', async () => {
    const { auth, login } = await setup();
    const [user, otherUser] = users;
    const session = await login(user);
    const other = await login(otherUser);

    await auth.endSessions(user.id);

    await expect(session.client.get('/auth/me')).resolves.toMatchResponse(401);
    await expect(other.client.get('/auth/me')).resolves.toMatchResponse(200);
  });

  test('a session started while the sessions end does not survive', async () => {
    const { auth, app } = await setup();
    const [user] = users;

    // The session read the epoch, then the sessions ended, then it was stored
    const set = tokenStorage.set.bind(tokenStorage);
    vi.spyOn(tokenStorage, 'set').mockImplementationOnce(async (...args) => {
      await auth.endSessions(user.id);
      return set(...args);
    });
    const { token } = await auth.createSession(user);

    const client = await createTestClient(app);

    await expect(
      client.get('/auth/me', bearer(token)),
    ).resolves.toMatchResponse(401);
  });

  test('a rotated token of an ended session does not work', async () => {
    const { auth, app, login } = await setup();
    const [user] = users;
    const { token } = await login(user);

    // The sessions end after the middleware accepted the token, but before
    // the token is rotated
    const touch = tokenStorage.touch.bind(tokenStorage);
    vi.spyOn(tokenStorage, 'touch').mockImplementationOnce(async (...args) => {
      await auth.endSessions(user.id);
      return touch(...args);
    });

    const client = await createTestClient(app);
    const response = await client.post<{ token: string }>(
      '/auth/token/refresh',
      bearer(token),
    );

    await expect(response).toMatchResponse(200, {
      token: expect.any(String),
      user: { id: user.id },
    });

    await expect(
      client.get('/auth/me', bearer(response.jsonData!.token)),
    ).resolves.toMatchResponse(401);
  });
});
