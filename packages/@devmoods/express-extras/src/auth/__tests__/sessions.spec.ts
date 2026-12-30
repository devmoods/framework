import * as crypto from 'node:crypto';

import { loadConfig } from '@devmoods/config';
import { decodeJwt } from 'jose';

import {
  type AuthOptions,
  createAccessToken,
  createAuth,
  MemoryTokenStorage,
  PasswordlessAuthProvider,
  RedisTokenStorage,
  TokenStorage,
} from '../../auth.js';
import { config } from '../../config.js';
import { errorHandler } from '../../errors.js';
import { impress } from '../../listen.js';
import { after, before } from '../../middleware.js';
import { createRedis } from '../../redis.js';
import { createTestClient } from '../../vitest/index.js';

vi.mock(import('jose'), { spy: true });

interface User {
  id: string;
}

const users: User[] = [{ id: '1' }, { id: '2' }];
const [user, otherUser] = users;

const sha256 = (value: string) =>
  crypto.createHash('sha256').update(value).digest('hex');

const bearer = (value: string, headers = {}) => ({
  headers: { Authorization: `Bearer ${value}`, ...headers },
});

const setup = (
  tokenStorage: TokenStorage,
  options: Partial<AuthOptions<User>> = {},
) => {
  const auth = createAuth<User>({
    getUserById: async (id) => users.find((u) => u.id === id)!,
    filterUser: ({ id }) => ({ id }),
    tokenStorage,
    providers: [
      PasswordlessAuthProvider<User>({
        getUserByEmail: async () => user,
        onLoginRequest: async () => {},
      }),
    ],
    ...options,
  });

  const app = impress();
  app.use(before({ auth }));
  app.use('/auth', auth.createRouter());
  app.get('/session-id', (_req, res) => {
    res.json({ sessionId: auth.useSessionId() ?? null });
  });
  app.use(after());
  app.use(errorHandler());

  /** Log in over HTTP, as a browser with this user agent. */
  const login = async (userAgent: string) => {
    const client = await createTestClient(app);
    const response = await client.post<{ token: string }>(
      '/auth/passwordless/login',
      {
        headers: { 'User-Agent': userAgent },
        body: JSON.stringify({
          type: 'token',
          token: await auth.createTemporaryToken(user),
        }),
      },
    );
    return { response, token: response.jsonData?.token as string };
  };

  const getStatus = async (token: string) => {
    const client = await createTestClient(app);
    return (await client.get('/auth/me', bearer(token))).status;
  };

  const listIds = async (userId = user.id) =>
    (await auth.listSessions(userId)).map(({ id }) => id);

  return { auth, app, login, getStatus, listIds };
};

/** A session from before there was a list of them. */
const createUnlistedSession = async (tokenStorage: TokenStorage) => {
  const { token, expiresIn } = await createAccessToken({ uid: user.id });
  await tokenStorage.set(sha256(token), user.id, expiresIn);
  return { token, sessionId: sha256(token) };
};

afterEach(() => {
  vi.useRealTimers();
});

describe.each(['redis', 'memory'])(
  'sessions of a user (%s storage)',
  (kind) => {
    let close = async () => {};
    let tokenStorage: TokenStorage;

    beforeEach(async () => {
      if (kind === 'redis') {
        const redis = createRedis();
        await redis.connect();
        close = async () => void (await redis.close());
        tokenStorage = new RedisTokenStorage(redis, crypto.randomUUID());
      } else {
        tokenStorage = new MemoryTokenStorage();
      }
    });

    afterEach(() => close());

    test('listSessions() has where and when each session started', async () => {
      const { auth, login } = setup(tokenStorage);

      await expect(auth.listSessions(user.id)).resolves.toEqual([]);

      const startedAfter = new Date();
      await login('Firefox');
      const { sessionId } = await auth.createSession(user);
      const { sessionId: withDetails } = await auth.createSession(user, {
        ip: '10.0.0.1',
        userAgent: 'x'.repeat(16_000),
      });
      await auth.createSession(otherUser);

      const sessions = await auth.listSessions(user.id);

      expect(sessions).toEqual([
        {
          id: withDetails,
          startedAt: expect.any(Date),
          refreshedAt: expect.any(Date),
          ip: '10.0.0.1',
          userAgent: 'x'.repeat(512),
        },
        {
          id: sessionId,
          startedAt: expect.any(Date),
          refreshedAt: expect.any(Date),
        },
        {
          id: expect.any(String),
          startedAt: expect.any(Date),
          refreshedAt: expect.any(Date),
          ip: expect.stringMatching(/127\.0\.0\.1|::1/),
          userAgent: 'Firefox',
        },
      ]);
      expect(sessions[2].startedAt.getTime()).toBeGreaterThanOrEqual(
        startedAfter.getTime(),
      );
    });

    test('useSessionId() is the id of the session of the request', async () => {
      const { auth, app } = setup(tokenStorage);
      const { token, sessionId } = await auth.createSession(user);
      const unlisted = await createUnlistedSession(tokenStorage);
      const client = await createTestClient(app);

      await expect(
        client.get('/session-id', bearer(token)),
      ).resolves.toMatchResponse(200, { sessionId });
      await expect(
        client.get('/session-id', bearer(unlisted.token)),
      ).resolves.toMatchResponse(200, { sessionId: unlisted.sessionId });
      await expect(client.get('/session-id')).resolves.toMatchResponse(200, {
        sessionId: null,
      });
    });

    test('both storage reads use one decode of the session cookie', async () => {
      const { app } = setup(tokenStorage);
      const { token, expiresIn } = await createAccessToken({ uid: user.id });

      // Older sessions use the hash of the token, including any spaces.
      const cookie = ` ${token} `;
      const sessionId = sha256(cookie);
      await tokenStorage.set(sessionId, user.id, expiresIn);

      const client = await createTestClient(app);
      await client.cookieJar.setCookie(
        `access_token=${encodeURIComponent(cookie)}`,
        'http://localhost',
      );

      vi.mocked(decodeJwt).mockClear();
      const get = vi.spyOn(tokenStorage, 'get');

      const response = await client.get('/session-id');

      await expect(response).toMatchResponse(200, { sessionId });
      expect(get).toHaveBeenCalledWith(`session-epoch:${user.id}`);
      expect(decodeJwt).toHaveBeenCalledExactlyOnceWith(token);
    });

    test('a refresh changes refreshedAt and keeps the rest', async () => {
      const { auth, app } = setup(tokenStorage);
      const { token, sessionId } = await auth.createSession(user, {
        ip: '10.0.0.1',
      });
      const other = await auth.createSession(user);
      const [otherBefore, sessionBefore] = await auth.listSessions(user.id);

      await new Promise((resolve) => setTimeout(resolve, 5));
      const client = await createTestClient(app);
      const refresh = await client.post<{ token: string }>(
        '/auth/token/refresh',
        bearer(token, { 'User-Agent': 'Other' }),
      );
      const sessions = await auth.listSessions(user.id);

      expect(refresh.jsonData!.token).toEqual(expect.any(String));
      expect(sessions.map(({ id }) => id)).toEqual([
        other.sessionId,
        sessionId,
      ]);
      expect(sessions[0]).toEqual(otherBefore);
      expect(sessions[1]).toEqual({
        ...sessionBefore,
        refreshedAt: expect.any(Date),
      });
      expect(sessions[1].refreshedAt.getTime()).toBeGreaterThan(
        sessionBefore.refreshedAt.getTime(),
      );
    });

    test('a session that is not listed works, also after a refresh', async () => {
      const { app, getStatus, listIds } = setup(tokenStorage);
      const { token } = await createUnlistedSession(tokenStorage);
      const client = await createTestClient(app);

      const refresh = await client.post<{ token: string }>(
        '/auth/token/refresh',
        bearer(token),
      );

      await expect(getStatus(refresh.jsonData!.token)).resolves.toBe(200);
      await expect(listIds()).resolves.toEqual([]);
    });

    test('endSession() ends one session', async () => {
      const { auth, getStatus, listIds } = setup(tokenStorage);
      const first = await auth.createSession(user);
      const second = await auth.createSession(user);

      await expect(auth.endSession(user.id, first.sessionId)).resolves.toBe(
        true,
      );

      await expect(getStatus(first.token)).resolves.toBe(401);
      await expect(getStatus(second.token)).resolves.toBe(200);
      await expect(listIds()).resolves.toEqual([second.sessionId]);
      await expect(tokenStorage.get('sessions:1')).resolves.not.toContain(
        first.sessionId,
      );

      // It is gone now
      await expect(auth.endSession(user.id, first.sessionId)).resolves.toBe(
        false,
      );

      // The list is removed with the last session
      await auth.endSession(user.id, second.sessionId);

      await expect(tokenStorage.get('sessions:1')).resolves.toBeNull();
    });

    test('endSession() does nothing with the session of another user', async () => {
      const { auth, getStatus, listIds } = setup(tokenStorage);
      const other = await auth.createSession(otherUser);
      await auth.endSessions(user.id);

      for (const id of [other.sessionId, 'session-epoch:1', 'sessions:2', '']) {
        await expect(auth.endSession(user.id, id)).resolves.toBe(false);
      }

      await expect(getStatus(other.token)).resolves.toBe(200);
      await expect(listIds(otherUser.id)).resolves.toEqual([other.sessionId]);
    });

    test('a logout removes the session from the list', async () => {
      const { auth, app, listIds } = setup(tokenStorage);
      const { token } = await auth.createSession(user);
      const kept = await auth.createSession(user);
      const client = await createTestClient(app);

      await client.post('/auth/logout', bearer(token));

      await expect(listIds()).resolves.toEqual([kept.sessionId]);
      // Not only left out: the details of the login are gone
      expect(JSON.parse((await tokenStorage.get('sessions:1'))!)).toHaveLength(
        1,
      );
    });

    test('a login that onUserLoggedIn stops is not listed', async () => {
      const { login } = setup(tokenStorage, {
        onUserLoggedIn: async () => {
          throw new Error('no');
        },
      });

      await expect((await login('Firefox')).response).toMatchResponse(500);
      await expect(tokenStorage.get('sessions:1')).resolves.toBeNull();
    });

    test('endSessions() empties the list', async () => {
      const { auth, listIds } = setup(tokenStorage);
      await auth.createSession(user);
      await auth.endSessions(user.id);

      await expect(tokenStorage.get('sessions:1')).resolves.toBeNull();

      const { sessionId } = await auth.createSession(user);

      await expect(listIds()).resolves.toEqual([sessionId]);
    });

    test('endSessions({ except }) ends all sessions but one', async () => {
      const { auth, app, getStatus, listIds } = setup(tokenStorage);
      const unlisted = await createUnlistedSession(tokenStorage);
      const kept = await auth.createSession(user);
      const ended = await auth.createSession(user);
      const other = await auth.createSession(otherUser);

      await auth.endSessions(user.id, { except: kept.sessionId });

      await expect(getStatus(kept.token)).resolves.toBe(200);
      await expect(getStatus(ended.token)).resolves.toBe(401);
      await expect(getStatus(unlisted.token)).resolves.toBe(401);
      await expect(getStatus(other.token)).resolves.toBe(200);
      await expect(listIds()).resolves.toEqual([kept.sessionId]);

      // The kept session can get a new token, and be kept again
      const client = await createTestClient(app);
      const refresh = await client.post<{ token: string }>(
        '/auth/token/refresh',
        bearer(kept.token),
      );
      const later = await auth.createSession(user);

      await expect(getStatus(later.token)).resolves.toBe(200);

      await auth.endSessions(user.id, { except: kept.sessionId });

      await expect(getStatus(refresh.jsonData!.token)).resolves.toBe(200);
      await expect(getStatus(later.token)).resolves.toBe(401);

      // Another one is kept, started in an epoch that kept a session
      const last = await auth.createSession(user);
      await auth.endSessions(user.id, { except: last.sessionId });

      await expect(getStatus(last.token)).resolves.toBe(200);
      await expect(getStatus(kept.token)).resolves.toBe(401);

      await auth.endSessions(user.id);

      await expect(getStatus(last.token)).resolves.toBe(401);
      await expect(listIds()).resolves.toEqual([]);
    });

    test('endSessions({ except }) keeps a session from before the list', async () => {
      const { auth, getStatus } = setup(tokenStorage);
      const { token, sessionId } = await createUnlistedSession(tokenStorage);

      await auth.endSessions(user.id, { except: sessionId });

      await expect(getStatus(token)).resolves.toBe(200);
    });

    test('endSessions({ except }) does not bring back an ended session', async () => {
      const { auth, getStatus } = setup(tokenStorage);
      const { token, sessionId } = await auth.createSession(user);
      await auth.endSessions(user.id);
      const [epoch] = (await tokenStorage.get('session-epoch:1'))!.split(':');
      const inEpoch = await auth.createSession(user);
      await auth.endSessions(user.id);

      for (const except of [
        sessionId,
        sessionId,
        inEpoch.sessionId,
        `${epoch}:${inEpoch.sessionId}`,
        '',
      ]) {
        await auth.endSessions(user.id, { except });

        // The session is still stored: only the epoch says that it has ended
        await tokenStorage.set(sessionId, user.id, 60);
        await tokenStorage.set(inEpoch.sessionId, user.id, 60);

        await expect(getStatus(token)).resolves.toBe(401);
        await expect(getStatus(inEpoch.token)).resolves.toBe(401);
      }
    });

    test('a session with an older token version is not listed', async () => {
      const { auth, getStatus, listIds } = setup(tokenStorage);
      const { token } = await auth.createSession(user);
      auth.setSessionTokenVersion('2');

      await expect(listIds()).resolves.toEqual([]);
      await expect(getStatus(token)).resolves.toBe(401);

      const { sessionId } = await auth.createSession(user);

      await expect(listIds()).resolves.toEqual([sessionId]);
    });

    test('a session of an epoch that the storage has lost does not work', async () => {
      const { auth, getStatus, listIds } = setup(tokenStorage);
      await auth.endSessions(user.id);
      const { token } = await auth.createSession(user);
      await tokenStorage.invalidate('session-epoch:1');

      await expect(listIds()).resolves.toEqual([]);
      await expect(getStatus(token)).resolves.toBe(401);
    });

    test.each(['no epoch', 'an epoch'])(
      'endSessions() wins over endSessions({ except }) at the same time, with %s before',
      async (epochBefore) => {
        const { auth, getStatus } = setup(tokenStorage);
        if (epochBefore === 'an epoch') {
          await auth.endSessions(user.id);
        }
        const { token, sessionId } = await auth.createSession(user);

        // All sessions end after the other call has read the epoch
        const get = tokenStorage.get.bind(tokenStorage);
        vi.spyOn(tokenStorage, 'get').mockImplementationOnce(async (key) => {
          const value = await get(key);
          await auth.endSessions(user.id);
          return value;
        });
        await auth.endSessions(user.id, { except: sessionId });

        await expect(getStatus(token)).resolves.toBe(401);
      },
    );

    test('sessions started at the same time are all listed', async () => {
      const { auth, listIds } = setup(tokenStorage);
      const started = await Promise.all(
        Array.from({ length: 10 }, () => auth.createSession(user)),
      );

      expect((await listIds()).toSorted()).toEqual(
        started.map(({ sessionId }) => sessionId).toSorted(),
      );
    });

    test('a session started while two calls end the sessions is listed', async () => {
      const { auth, listIds } = setup(tokenStorage);
      await auth.createSession(user);

      // The first call has set its epoch, and done its first read to clean the
      // list. The new session is in a newer epoch than what that call knows.
      let sessionId = '';
      const get = tokenStorage.get.bind(tokenStorage);
      vi.spyOn(tokenStorage, 'get').mockImplementationOnce(async (key) => {
        const value = await get(key);
        await auth.endSessions(user.id);
        ({ sessionId } = await auth.createSession(user));
        return value;
      });
      await auth.endSessions(user.id);

      await expect(listIds()).resolves.toEqual([sessionId]);
    });

    test('the last 100 sessions are listed, and the others still work', async () => {
      const { auth, getStatus, listIds } = setup(tokenStorage);
      const first = await auth.createSession(user);
      const started: string[] = [];

      for (let i = 0; i < 100; i++) {
        started.unshift((await auth.createSession(user)).sessionId);
      }

      await expect(listIds()).resolves.toEqual(started);
      await expect(getStatus(first.token)).resolves.toBe(200);
    });

    test('sessions have ended also when the list can not be cleaned', async () => {
      const { auth, app, getStatus, listIds } = setup(tokenStorage);
      const [first, second, third] = [
        await auth.createSession(user),
        await auth.createSession(user),
        await auth.createSession(user),
      ];
      const client = await createTestClient(app);

      const get = tokenStorage.get.bind(tokenStorage);
      const spy = vi.spyOn(tokenStorage, 'get').mockImplementation((key) => {
        if (key === 'sessions:1') {
          return Promise.reject(new Error('storage is down'));
        }
        return get(key);
      });

      await expect(auth.endSession(user.id, first.sessionId)).resolves.toBe(
        true,
      );
      await expect(
        client.post('/auth/logout', bearer(second.token)),
      ).resolves.toMatchResponse(204);

      spy.mockRestore();

      await expect(listIds()).resolves.toEqual([third.sessionId]);

      vi.spyOn(tokenStorage, 'get').mockImplementationOnce(() =>
        Promise.reject(new Error('storage is down')),
      );
      await auth.endSessions(user.id);

      await expect(listIds()).resolves.toEqual([]);
      await expect(getStatus(third.token)).resolves.toBe(401);
    });
  },
);

test('expired sessions leave the list, and it lives as long as the last one', async () => {
  vi.useFakeTimers();
  const tokenStorage = new MemoryTokenStorage();
  const { auth, listIds } = setup(tokenStorage);
  const hour = 3600;

  const setTokenExpires = (seconds: number) =>
    loadConfig(config, { ...process.env, AUTH_TOKEN_EXPIRES: `${seconds}` });
  onTestFinished(() => {
    loadConfig(config);
  });

  setTokenExpires(10 * hour);
  const long = await auth.createSession(user);
  setTokenExpires(hour);
  const short = await auth.createSession(user);

  await expect(listIds()).resolves.toEqual([short.sessionId, long.sessionId]);

  vi.advanceTimersByTime(hour * 1000);

  await expect(listIds()).resolves.toEqual([long.sessionId]);

  // The next login removes the details of the expired one
  const last = await auth.createSession(user);
  const stored = JSON.parse((await tokenStorage.get('sessions:1'))!);

  expect(stored.map(({ id }: { id: string }) => id)).toEqual([
    last.sessionId,
    long.sessionId,
  ]);

  vi.advanceTimersByTime(9 * hour * 1000);

  await expect(tokenStorage.get('sessions:1')).resolves.toBeNull();
});

test('a storage without add() works', async () => {
  class OldTokenStorage extends TokenStorage {
    #storage = new MemoryTokenStorage();
    set = this.#storage.set.bind(this.#storage);
    get = this.#storage.get.bind(this.#storage);
    invalidate = this.#storage.invalidate.bind(this.#storage);
    compareAndSwap = this.#storage.compareAndSwap.bind(this.#storage);
    touch = this.#storage.touch.bind(this.#storage);
  }

  const tokenStorage = new OldTokenStorage();
  const { auth, getStatus, listIds } = setup(tokenStorage);
  const kept = await auth.createSession(user);
  const ended = await auth.createSession(user);
  await auth.endSessions(user.id, { except: kept.sessionId });

  await expect(listIds()).resolves.toEqual([kept.sessionId]);
  await expect(getStatus(kept.token)).resolves.toBe(200);
  await expect(getStatus(ended.token)).resolves.toBe(401);

  await expect(tokenStorage.add('session-epoch:1', 'x', 60)).resolves.toBe(
    false,
  );
});
