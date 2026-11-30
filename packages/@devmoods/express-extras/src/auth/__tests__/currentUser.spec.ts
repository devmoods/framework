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

const setup = async ({ withBefore = true } = {}) => {
  const tokenStorage = new MemoryTokenStorage();
  const getUserById = vi.fn(async (id: string) => ({ id }));
  const auth = createAuth<User>({
    getUserById,
    filterUser: (u) => u,
    tokenStorage,
    providers: [],
  });

  const app = impress();
  app.use(withBefore ? before({ auth }) : before());
  app.use('/auth', auth.createRouter());
  app.get(
    '/protected',
    auth.middleware(false),
    auth.middleware(),
    auth.protect(),
    (req, res) => {
      res.json(auth.useCurrentUser());
    },
  );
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
  };

  const cookieToken = async () =>
    (await client.cookieJar.getCookies('http://localhost')).find(
      (cookie) => cookie.key === 'access_token',
    )?.value;

  const get = vi.spyOn(tokenStorage, 'get');

  return { client, getUserById, get, login, cookieToken };
};

afterEach(() => {
  vi.restoreAllMocks();
});

test.each([
  ['before() + middleware() + protect()', true],
  ['middleware() + protect() only', false],
])('the token is checked once per request: %s', async (_, withBefore) => {
  const { client, getUserById, get, login } = await setup({ withBefore });
  await login();
  get.mockClear();

  await expect(client.get('/protected')).resolves.toMatchResponse(200, user);
  // The session and the session epoch
  expect(get).toHaveBeenCalledTimes(2);
  expect(getUserById).toHaveBeenCalledTimes(1);

  await expect(client.get('/auth/me')).resolves.toMatchResponse(200, user);
  expect(get).toHaveBeenCalledTimes(4);
  expect(getUserById).toHaveBeenCalledTimes(2);
});

test('protect() checks the token when nothing else did', async () => {
  const { client, login, cookieToken } = await setup({ withBefore: false });

  await expect(client.get('/protected')).resolves.toMatchResponse(401);

  await login('wrong-secret');
  await expect(client.get('/protected')).resolves.toMatchResponse(
    401,
    expect.objectContaining({ detail: 'Invalid token' }),
  );
  expect(await cookieToken()).toBeUndefined();
});

test('a storage error fails the request', async () => {
  const { client, get, login } = await setup();
  await login();
  get.mockClear();
  get.mockRejectedValue(new Error('storage unavailable'));

  await expect(client.get('/protected')).resolves.toMatchResponse(500);
  expect(get).toHaveBeenCalledTimes(1);
});
