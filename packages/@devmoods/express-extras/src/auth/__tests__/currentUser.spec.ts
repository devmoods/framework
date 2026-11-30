import {
  MemoryTokenStorage,
  createAccessToken,
  createAuth,
} from '../../auth.js';
import { errorHandler } from '../../errors.js';
import { impress } from '../../listen.js';
import { after, before } from '../../middleware.js';
import { createTestClient } from '../../vitest/index.js';

interface User {
  id: string;
}

const user: User = { id: '1' };

const setup = async () => {
  const tokenStorage = new MemoryTokenStorage();
  const getUserById = vi.fn(async (id: string) => ({ id }));
  const auth = createAuth<User>({
    getUserById,
    filterUser: (u) => u,
    tokenStorage,
    providers: [],
  });

  const app = impress();
  app.use(before({ auth }));
  app.use('/auth', auth.createRouter());
  app.get('/public', (req, res) => {
    res.json({ user: auth.useCurrentUser() ?? null });
  });
  app.get('/maybe', async (req, res) => {
    const current = await auth.getCurrentUser();
    res.json({ user: current ?? null, useCurrentUser: auth.useCurrentUser() });
  });
  app.get(
    '/protected',
    auth.middleware(false),
    auth.protect(),
    async (req, res) => {
      const [first, second] = await Promise.all([
        auth.getCurrentUser(),
        auth.getCurrentUser(),
      ]);
      res.json({ first, second, useCurrentUser: auth.useCurrentUser() });
    },
  );
  app.get('/admin', auth.protect(), (req, res) => {
    res.json(auth.useCurrentUser());
  });
  app.get('/streaming', async (req, res) => {
    res.write('a');
    const current = await auth.getCurrentUser();
    res.end(current?.id ?? '-');
  });
  app.use(after());
  app.use(errorHandler());

  const client = await createTestClient(app, {
    headers: { accept: 'application/json' },
  });

  const login = async (secret?: string) => {
    const { token, sessionId } = await auth.createSession(user);
    let cookieToken = token;
    if (secret) {
      cookieToken = (
        await createAccessToken({ uid: user.id, sid: sessionId }, '1', secret)
      ).token;
    }
    await client.cookieJar.setCookie(
      `access_token=${cookieToken}`,
      'http://localhost',
    );
    return { token: cookieToken, sessionId };
  };

  const cookieToken = async () =>
    (await client.cookieJar.getCookies('http://localhost')).find(
      (cookie) => cookie.key === 'access_token',
    )?.value;

  const get = vi.spyOn(tokenStorage, 'get');

  return { auth, client, tokenStorage, getUserById, get, login, cookieToken };
};

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

test('a public route does no auth work', async () => {
  const { client, getUserById, get, login } = await setup();
  await login();
  get.mockClear();

  await expect(client.get('/public')).resolves.toMatchResponse(200, {
    user: null,
  });
  expect(get).not.toHaveBeenCalled();
  expect(getUserById).not.toHaveBeenCalled();
});

test('the token is checked once per request', async () => {
  const { client, getUserById, get, login } = await setup();
  await login();
  get.mockClear();

  await expect(client.get('/protected')).resolves.toMatchResponse(200, {
    first: user,
    second: user,
    useCurrentUser: user,
  });
  // The session and the session epoch
  expect(get).toHaveBeenCalledTimes(2);
  expect(getUserById).toHaveBeenCalledTimes(1);

  // Each request checks it again
  await expect(client.get('/protected')).resolves.toMatchResponse(200);
  expect(getUserById).toHaveBeenCalledTimes(2);
});

test('getCurrentUser() loads the user on a public route', async () => {
  const { client, get, login } = await setup();

  await expect(client.get('/maybe')).resolves.toMatchResponse(200, {
    user: null,
  });
  expect(get).not.toHaveBeenCalled();

  await login();
  await expect(client.get('/maybe')).resolves.toMatchResponse(200, {
    user,
    useCurrentUser: user,
  });
});

test('getCurrentUser() treats a bad token as logged out, and clears it', async () => {
  const { client, tokenStorage, login, cookieToken } = await setup();
  const { sessionId } = await login('wrong-secret');

  await expect(client.get('/public')).resolves.toMatchResponse(200);
  expect(await cookieToken()).toBeDefined();

  await expect(client.get('/maybe')).resolves.toMatchResponse(200, {
    user: null,
  });
  expect(await cookieToken()).toBeUndefined();
  // Not verified, so the session is kept
  await expect(tokenStorage.get(sessionId)).resolves.toBe(user.id);
});

test.each(['/admin', '/protected'])(
  'protect() rejects a bad token (%s)',
  async (path) => {
    const { client, login, cookieToken } = await setup();
    await login('wrong-secret');

    await expect(client.get(path)).resolves.toMatchResponse(
      401,
      expect.objectContaining({ detail: 'Invalid token' }),
    );
    expect(await cookieToken()).toBeUndefined();
  },
);

test('getCurrentUser() after the headers are sent', async () => {
  const { client, login, cookieToken } = await setup();

  // A bad token can not be cleared
  const { token } = await login('wrong-secret');
  const response = await client.get('/streaming');
  expect(response.status).toBe(200);
  await expect(response.text()).resolves.toBe('a-');
  expect(await cookieToken()).toBe(token);

  // A token near expiry is not rotated
  vi.useFakeTimers({ toFake: ['Date'] });
  const valid = await login();
  vi.setSystemTime(Date.now() + 50 * 60 * 1000);
  const refreshed = await client.get('/streaming');
  await expect(refreshed.text()).resolves.toBe(`a${user.id}`);
  expect(await cookieToken()).toBe(valid.token);

  // Before the headers are sent, it is
  await expect(client.get('/maybe')).resolves.toMatchResponse(200);
  expect(await cookieToken()).not.toBe(valid.token);
});

test('getCurrentUser() outside a request', async () => {
  const { auth } = await setup();
  await expect(auth.getCurrentUser()).resolves.toBeUndefined();
});

test('a storage error fails the request', async () => {
  const { client, get, login } = await setup();
  await login();
  get.mockRejectedValue(new Error('storage unavailable'));

  await expect(client.get('/maybe')).resolves.toMatchResponse(500);
  await expect(client.get('/protected')).resolves.toMatchResponse(500);
  // No auth work, so no error
  await expect(client.get('/public')).resolves.toMatchResponse(200);
});

test('getCurrentUser() of an auth that before() does not know', async () => {
  const first = await setup();
  const other = createAuth<User>({
    getUserById: async (id) => ({ id: `other-${id}` }),
    filterUser: (u) => u,
    tokenStorage: new MemoryTokenStorage(),
    providers: [],
  });

  const app = impress();
  app.use(before({ auth: first.auth }));
  app.get('/', async (req, res) => {
    res.json({ user: (await other.getCurrentUser()) ?? null });
  });
  app.use(errorHandler());

  const client = await createTestClient(app, {
    headers: { accept: 'application/json' },
  });
  const { token } = await first.auth.createSession(user);
  await expect(
    client.get('/', { headers: { Authorization: `Bearer ${token}` } }),
  ).resolves.toMatchResponse(200, { user: null });
});
