import {
  type AnyUser,
  type AuthProvider,
  MemoryTokenStorage,
  PasswordlessAuthProvider,
} from '../auth.js';
import { InvalidToken } from '../auth/errors.js';
import { before, createAuth, impress } from '../hono/index.js';
import { jsonSchema } from '../validate.js';
import { createTestClient } from '../vitest/index.js';

interface User {
  id: string;
  email: string;
}

const users = new Map<string, User>([['1', { id: '1', email: 'a@b.c' }]]);

/** Logs in by id, redirects with `?go`, and calls next() with `?next`. */
function DummyAuthProvider(): AuthProvider<User> {
  return {
    setupRoutes(router, context) {
      router.post(
        '/dummy/login',
        {
          request: jsonSchema<{ id: string }>({
            type: 'object',
            properties: { id: { type: 'string' } },
            required: ['id'],
          }),
        },
        async (req, res) => {
          const user = await context.getUserById(req.body.id);
          const token = await context.login(req, res, user);
          if (req.query.go) {
            return res.redirect('/welcome');
          }
          return token;
        },
      );
      router.get(
        '/dummy/next',
        {},
        context.middleware(false),
        (req, res, next) => next(),
      );
    },
  };
}

function createApp() {
  const tokenStorage = new MemoryTokenStorage();
  const sentCodes: string[] = [];
  const auth = createAuth<User>({
    tokenStorage,
    getUserById: async (id) => users.get(id)!,
    filterUser: ({ id }) => ({ id }),
    loginUrl: '/login',
    providers: [
      DummyAuthProvider(),
      PasswordlessAuthProvider<User>({
        getUserByEmail: async (email) =>
          [...users.values()].find((u) => u.email === email) ?? null,
        async onLoginRequest(user, challengeId, token, otp) {
          sentCodes.push(otp);
        },
      }),
    ],
  });

  const app = impress();
  app.use(before({ auth }));
  app.route('/auth', auth.createRouter().getRouter());
  app.get('/private', auth.protect(), (c) =>
    c.json({ user: auth.useCurrentUser() }),
  );
  app.get(
    '/admin',
    auth.protect(() => false),
    (c) => c.text('admin'),
  );
  app.get('/strict', auth.middleware(), (c) => c.text('in'));
  return { app, auth, tokenStorage, sentCodes };
}

const html = { Accept: 'text/html' };

test('login, me, refresh and logout', async () => {
  const { app, sentCodes } = createApp();
  const client = await createTestClient(app, { retryOn: () => () => false });

  expect((await client.get('/auth/me')).status).toBe(401);
  expect((await client.get('/private')).status).toBe(401);
  expect((await client.get('/private', { headers: html })).status).toBe(302);
  expect((await client.post('/auth/token/refresh')).jsonData).toEqual({
    token: null,
    user: null,
  });

  const login = await client.post('/auth/dummy/login', {
    body: JSON.stringify({ id: '1' }),
  });
  expect(login.status).toBe(200);
  expect(login.headers.getSetCookie()).toContainEqual(
    expect.stringMatching(/^access_token=/),
  );

  expect((await client.get('/auth/me')).jsonData).toEqual({ id: '1' });
  expect((await client.get('/private')).jsonData).toEqual({
    user: users.get('1'),
  });
  expect((await client.get('/strict')).status).toBe(200);
  expect((await client.get('/admin')).status).toBe(403);
  expect((await client.get('/admin', { headers: html })).status).toBe(302);
  expect((await client.post('/auth/token/refresh')).jsonData).toMatchObject({
    token: expect.any(String),
    user: { id: '1' },
  });
  expect((await client.get('/auth/reset/abcdef')).status).toBe(200);
  expect((await client.get('/auth/reset/abc')).status).toBe(400);

  expect(
    (await client.post('/auth/logout', { headers: html })).headers.get(
      'location',
    ),
  ).toBe('/login');
  expect((await client.get('/auth/me')).status).toBe(401);

  // Passwordless, with the code from the "email"
  const { challengeId } = (
    await client.post('/auth/passwordless/request-token', {
      body: JSON.stringify({ email: 'a@b.c' }),
    })
  ).jsonData as { challengeId: string };
  const passwordless = await client.post('/auth/passwordless/login', {
    body: JSON.stringify({ type: 'otp', challengeId, otp: sentCodes[0] }),
  });
  expect([passwordless.status, passwordless.jsonData, sentCodes]).toEqual([
    201,
    expect.anything(),
    [expect.any(String)],
  ]);
  expect((await client.post('/auth/logout')).status).toBe(204);
});

test('a provider can redirect', async () => {
  const { app } = createApp();
  const client = await createTestClient(app);
  const response = await client.post('/auth/dummy/login?go=1', {
    body: JSON.stringify({ id: '1' }),
  });
  expect(response.status).toBe(302);
  expect(response.headers.get('location')).toBe('/welcome');
  expect(response.headers.getSetCookie()).toContainEqual(
    expect.stringMatching(/^access_token=/),
  );
});

test('next() is not for providers', async () => {
  const { app } = createApp();
  const client = await createTestClient(app, { retryOn: () => () => false });
  expect((await client.get('/auth/dummy/next')).status).toBe(500);
});

test('a session that ends during refresh gives no token', async () => {
  const { app, tokenStorage } = createApp();
  const client = await createTestClient(app);
  await client.post('/auth/dummy/login', { body: JSON.stringify({ id: '1' }) });

  const touch = vi
    .spyOn(tokenStorage, 'touch')
    .mockResolvedValueOnce(false as never);
  expect((await client.post('/auth/token/refresh')).jsonData).toEqual({
    token: null,
    user: null,
  });
  expect(touch).toHaveBeenCalled();

  await client.post('/auth/dummy/login', { body: JSON.stringify({ id: '1' }) });
  touch.mockRejectedValueOnce(new Error('storage down'));
  const failed = await client.post('/auth/token/refresh');
  expect(failed.status).toBe(500);
  expect(new InvalidToken('x')).toBeInstanceOf(Error);
});

test('the user type flows through', () => {
  const { auth } = createApp();
  expectTypeOf(auth.useCurrentUser()).toEqualTypeOf<User | undefined>();
  expectTypeOf<User>().toExtend<AnyUser>();
});
