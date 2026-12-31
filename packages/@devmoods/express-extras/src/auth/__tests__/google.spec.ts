import { createHash, randomUUID } from 'node:crypto';

import { overrideConfig } from '@devmoods/config';

import {
  createAuth,
  GoogleAuthProvider,
  RedisTokenStorage,
} from '../../auth.js';
import { errorHandler } from '../../errors.js';
import { createExpressServer } from '../../listen.js';
import { after, before } from '../../middleware.js';
import { createRedis } from '../../redis.js';
import { createRouter } from '../../router.js';
import { createTestClient, type TestClient } from '../../vitest/index.js';
import * as googleClient from '../google-client.js';

interface User {
  id: string;
  email: string;
  name: string;
  googleIdentifier: string;
}

let resetConfig: (() => void) | undefined;

afterEach(() => {
  vi.restoreAllMocks();
  resetConfig?.();
  resetConfig = undefined;
});

const acceptTypes = ['application/json', 'text/html', '*/*'] as const;

/** Starts a login like a browser does, and returns its `state`. */
async function startLogin(client: TestClient, next?: string) {
  const query = next === undefined ? '' : `?next=${encodeURIComponent(next)}`;
  const response = await client.get(`/auth/google/login${query}`);

  await expect(response).toMatchResponse(302);

  return new URL(response.headers.get('location')!).searchParams.get('state')!;
}

test.each(acceptTypes)('auth/google', async (accept) => {
  resetConfig = overrideConfig({ AUTH_JWT_SECRET: 'test-secret' });

  const users = new Map<string, User>();

  const redis = createRedis();
  await redis.connect();

  const getUserById = async (id: string) => {
    return users.get(id)!;
  };

  const redirectUri = '/';

  const auth = createAuth({
    getUserById,
    providers: [
      GoogleAuthProvider({
        clientId: 'test',
        clientSecret: 'test',
        redirectUri,
        getOrCreateUserFromUserIdentifier: async (userIdentifier, profile) => {
          for (const user of users.values()) {
            if (user.googleIdentifier === userIdentifier) {
              return user;
            }
          }
          const user: User = {
            id: randomUUID(),
            name: profile.fullName,
            email: profile.email,
            googleIdentifier: userIdentifier,
          };
          users.set(user.id, user);
          return user;
        },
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

  const exchangeSpy = vi.spyOn(googleClient, 'exchangeGoogleAuthorizationCode');
  const verifySpy = vi.spyOn(googleClient, 'verifyGoogleIdToken');

  const client = await createTestClient(server, {
    headers: { accept },
  });

  let response = await client.get('/auth/google/login');

  await expect(response).toMatchResponse(302);
  expect(response.headers.get('location')).toContain(
    'https://accounts.google.com/o/oauth2/v2/auth',
  );

  const loginParams = new URL(response.headers.get('location')!).searchParams;

  expect(loginParams.get('redirect_uri')).toBe(redirectUri);
  expect(loginParams.get('scope')).toBe('openid email profile');

  response = await client.get('/auth/google/callback?error=failed');

  await expect(response).toMatchResponse(302);
  expect(response.headers.get('location')).toEqual('/?error=google_login');

  response = await client.get('/auth/google/callback?code=123');

  await expect(response).toMatchResponse(
    400,
    expect.objectContaining({ reason: 'Missing code, scope or state' }),
  );

  // A query value given twice is a list, not a string.
  response = await client.get('/auth/google/login?next=/a&next=/b');

  await expect(response).toMatchResponse(400);

  response = await client.get(
    '/auth/google/callback?code=1&code=2&scope=email openid profile&state=456',
  );

  await expect(response).toMatchResponse(400);

  response = await client.get(
    '/auth/google/callback?code=123&scope=foo&state=456',
  );

  await expect(response).toMatchResponse(
    400,
    expect.objectContaining({
      reason: 'Missing required scopes: openid, email, profile',
    }),
  );

  // Substring match must not satisfy required scopes
  response = await client.get(
    '/auth/google/callback?code=123&scope=notemail notopenid notprofile&state=456',
  );

  await expect(response).toMatchResponse(
    400,
    expect.objectContaining({
      reason: 'Missing required scopes: openid, email, profile',
    }),
  );

  // Full Google OAuth scope URIs are accepted
  response = await client.get(
    '/auth/google/callback?code=123&scope=https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/userinfo.profile openid&state=456',
  );

  await expect(response).toMatchResponse(
    401,
    expect.objectContaining({
      detail: 'Invalid state',
    }),
  );

  response = await client.get(
    '/auth/google/callback?code=123&scope=email openid profile&state=456',
  );

  await expect(response).toMatchResponse(
    401,
    expect.objectContaining({
      detail: 'Invalid state',
    }),
  );

  exchangeSpy.mockRejectedValue(new Error('test'));

  let state = await startLogin(client);
  response = await client.get(
    `/auth/google/callback?code=123&scope=email openid profile&state=${state}`,
  );

  await expect(response).toMatchResponse(
    401,
    expect.objectContaining({
      detail: 'Invalid authorization code',
    }),
  );

  exchangeSpy.mockResolvedValue({
    id_token: 'test-id-token',
  });
  verifySpy.mockRejectedValue(new Error('invalid payload'));

  state = await startLogin(client);
  response = await client.get(
    `/auth/google/callback?code=123&scope=email openid profile&state=${state}`,
  );

  await expect(response).toMatchResponse(
    401,
    expect.objectContaining({
      detail: 'Token from Google contains invalid payload',
    }),
  );

  exchangeSpy.mockResolvedValue({
    id_token: null,
  });
  verifySpy.mockResolvedValue({
    sub: '123',
    name: 'Test',
    email: 'test@example.com',
    email_verified: true,
  } as any);

  state = await startLogin(client);
  response = await client.get(
    `/auth/google/callback?code=123&scope=email openid profile&state=${state}`,
  );

  await expect(response).toMatchResponse(
    401,
    expect.objectContaining({
      detail: 'Invalid id token',
    }),
  );

  exchangeSpy.mockResolvedValue({
    id_token: 'test-id-token',
  });
  verifySpy.mockResolvedValue({
    name: 'Test',
    email: 'test@example.com',
    email_verified: true,
  } as any);

  state = await startLogin(client);
  response = await client.get(
    `/auth/google/callback?code=123&scope=email openid profile&state=${state}`,
  );

  await expect(response).toMatchResponse(
    401,
    expect.objectContaining({
      detail: 'Token from Google is missing subject',
    }),
  );

  verifySpy.mockResolvedValue({
    sub: '123',
    name: 'Test',
    email: 'test@example.com',
    email_verified: false,
  } as any);

  state = await startLogin(client);
  response = await client.get(
    `/auth/google/callback?code=123&scope=email openid profile&state=${state}`,
  );

  await expect(response).toMatchResponse(
    401,
    expect.objectContaining({
      detail: 'Token from Google contains unverified email',
    }),
  );

  verifySpy.mockResolvedValue({
    sub: '123',
    name: 'Test',
    email: 'test@example.com',
    email_verified: true,
  } as any);

  state = await startLogin(client);
  response = await client.get(
    `/auth/google/callback?code=123&scope=email openid profile&state=${state}`,
  );

  if (accept === 'text/html') {
    expect(response.status).toBe(200);
    await expect(response.text()).resolves.toContain('content="0;url=/"');
  } else {
    await expect(response).toMatchResponse(
      201,
      expect.objectContaining({
        token: expect.any(String),
      }),
    );
  }
});

test('auth/google validates hosted domain when configured', async () => {
  resetConfig = overrideConfig({ AUTH_JWT_SECRET: 'test-secret' });

  const users = new Map<string, User>();

  const redis = createRedis();
  await redis.connect();

  const auth = createAuth({
    async getUserById(id: string) {
      return users.get(id)!;
    },
    providers: [
      GoogleAuthProvider({
        clientId: 'test',
        clientSecret: 'test',
        redirectUri: '/',
        hostedDomain: 'example.com',
        async getOrCreateUserFromUserIdentifier(userIdentifier, profile) {
          const user: User = {
            id: randomUUID(),
            email: profile.email,
            googleIdentifier: userIdentifier,
            name: profile.fullName,
          };
          users.set(user.id, user);
          return user;
        },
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

  vi.spyOn(googleClient, 'exchangeGoogleAuthorizationCode').mockResolvedValue({
    id_token: 'test-id-token',
  });
  vi.spyOn(googleClient, 'verifyGoogleIdToken').mockResolvedValue({
    sub: '123',
    name: 'Test',
    email: 'test@example.com',
    email_verified: true,
    hd: 'other.example.com',
  } as any);

  const client = await createTestClient(server, {
    headers: { accept: 'application/json' },
  });
  const state = await startLogin(client);
  const response = await client.get(
    `/auth/google/callback?code=123&scope=email openid profile&state=${state}`,
  );

  await expect(response).toMatchResponse(
    401,
    expect.objectContaining({
      detail: 'Token from Google contains invalid hosted domain',
    }),
  );
});

test('auth/google defaults missing name to empty string', async () => {
  resetConfig = overrideConfig({ AUTH_JWT_SECRET: 'test-secret' });

  const users = new Map<string, User>();
  let capturedProfile:
    | {
        email: string;
        fullName: string;
      }
    | undefined;

  const redis = createRedis();
  await redis.connect();

  const auth = createAuth({
    async getUserById(id: string) {
      return users.get(id)!;
    },
    providers: [
      GoogleAuthProvider({
        clientId: 'test',
        clientSecret: 'test',
        redirectUri: '/',
        async getOrCreateUserFromUserIdentifier(userIdentifier, profile) {
          capturedProfile = profile;
          const user: User = {
            id: randomUUID(),
            email: profile.email,
            googleIdentifier: userIdentifier,
            name: profile.fullName,
          };
          users.set(user.id, user);
          return user;
        },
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

  vi.spyOn(googleClient, 'exchangeGoogleAuthorizationCode').mockResolvedValue({
    id_token: 'test-id-token',
  });
  vi.spyOn(googleClient, 'verifyGoogleIdToken').mockResolvedValue({
    sub: '123',
    email: 'test@example.com',
    email_verified: true,
  } as any);

  const client = await createTestClient(server, {
    headers: { accept: 'application/json' },
  });
  const state = await startLogin(client);
  const response = await client.get(
    `/auth/google/callback?code=123&scope=email openid profile&state=${state}`,
  );

  await expect(response).toMatchResponse(
    201,
    expect.objectContaining({
      token: expect.any(String),
    }),
  );
  expect(capturedProfile).toEqual({
    email: 'test@example.com',
    fullName: '',
  });
});

async function setupGoogleLogin({
  redirectUri = '/auth/google/callback',
  loginUrl,
  sameSite = 'strict',
}: {
  redirectUri?: string;
  loginUrl?: string;
  sameSite?: 'strict' | 'lax';
} = {}) {
  resetConfig = overrideConfig({
    AUTH_JWT_SECRET: 'test-secret',
    AUTH_COOKIE_SAME_SITE: sameSite,
  });

  const redis = createRedis();
  await redis.connect();

  const user: User = {
    id: randomUUID(),
    email: 'test@example.com',
    name: 'Test',
    googleIdentifier: '123',
  };

  const auth = createAuth({
    loginUrl,
    async getUserById() {
      return user;
    },
    providers: [
      GoogleAuthProvider({
        clientId: 'test',
        clientSecret: 'test',
        redirectUri,
        async getOrCreateUserFromUserIdentifier() {
          return user;
        },
      }),
    ],
    tokenStorage: new RedisTokenStorage(redis),
    filterUser: (u) => u,
  });

  const app = createRouter();
  const server = createExpressServer(app);
  app.use(before({ csrf: false }));
  app.use('/auth', auth.createRouter());
  app.use(after());
  app.use(errorHandler());

  const exchangeSpy = vi
    .spyOn(googleClient, 'exchangeGoogleAuthorizationCode')
    .mockResolvedValue({ id_token: 'test-id-token' });
  vi.spyOn(googleClient, 'verifyGoogleIdToken').mockResolvedValue({
    sub: '123',
    name: 'Test',
    email: 'test@example.com',
    email_verified: true,
  } as any);

  const client = await createTestClient(server, {
    headers: { accept: 'application/json' },
  });

  const callback = (browser: TestClient, state: string) =>
    browser.get(
      `/auth/google/callback?code=123&scope=email openid profile&state=${encodeURIComponent(state)}`,
    );

  return { auth, client, exchangeSpy, callback };
}

const loginCookie = (response: Response) =>
  response.headers
    .getSetCookie()
    .find((cookie) => cookie.startsWith('google_login='));

test('auth/google login binds the flow to the browser with PKCE', async () => {
  const { client, exchangeSpy, callback } = await setupGoogleLogin();

  const response = await client.get('/auth/google/login');

  await expect(response).toMatchResponse(302);

  const params = new URL(response.headers.get('location')!).searchParams;

  expect(params.has('access_type')).toBe(false);
  expect(params.get('code_challenge_method')).toBe('S256');

  const cookie = loginCookie(response)!;

  expect(cookie).toContain('HttpOnly');
  expect(cookie).toContain('SameSite=Lax');
  expect(cookie).toContain('Path=/auth/google/callback');
  expect(cookie).toContain('Max-Age=3600');
  expect(cookie).not.toContain('Secure');

  const state = params.get('state')!;

  await expect(await callback(client, state)).toMatchResponse(
    201,
    expect.objectContaining({ token: expect.any(String) }),
  );

  const { codeVerifier } = exchangeSpy.mock.calls[0]![0];

  expect(codeVerifier).toMatch(/^[\w-]{43}$/);
  expect(params.get('code_challenge')).toBe(
    createHash('sha256').update(codeVerifier).digest('base64url'),
  );
});

test('auth/google sets a Secure cookie in production', async () => {
  const { client } = await setupGoogleLogin();
  vi.stubEnv('NODE_ENV', 'production');
  try {
    const response = await client.get('/auth/google/login');

    expect(loginCookie(response)).toContain('Secure');
  } finally {
    vi.unstubAllEnvs();
  }
});

test('auth/google rejects a callback without the cookie', async () => {
  const { client, exchangeSpy, callback } = await setupGoogleLogin();

  // The attacker starts a login, and sends the callback URL to a victim.
  const state = await startLogin(client);
  const victim = await client.duplicate();

  await expect(await callback(victim, state)).toMatchResponse(
    401,
    expect.objectContaining({ detail: 'Invalid state' }),
  );
  expect(exchangeSpy).not.toHaveBeenCalled();

  // A victim with its own login running is not fooled either.
  await startLogin(victim);

  await expect(await callback(victim, state)).toMatchResponse(
    401,
    expect.objectContaining({ detail: 'Invalid state' }),
  );
  expect(exchangeSpy).not.toHaveBeenCalled();
});

test('auth/google rejects a state token that was not made by the login', async () => {
  const { auth, client, exchangeSpy, callback } = await setupGoogleLogin();

  await startLogin(client);
  const state = await auth.createTemporaryToken(null, {
    purpose: 'google-login',
  });

  await expect(await callback(client, state)).toMatchResponse(
    401,
    expect.objectContaining({ detail: 'Invalid state' }),
  );
  expect(exchangeSpy).not.toHaveBeenCalled();
});

test.each([
  ['empty', ''],
  ['without a code verifier', 'abc'],
  ['with too many parts', 'a.b.c.d'],
])('auth/google rejects a cookie that is %s', async (_, value) => {
  const { client, exchangeSpy } = await setupGoogleLogin();

  const state = await startLogin(client);
  const other = await client.duplicate();
  const response = await other.get(
    `/auth/google/callback?code=123&scope=email openid profile&state=${state}`,
    { headers: { cookie: `google_login=${value}` } },
  );

  await expect(response).toMatchResponse(
    401,
    expect.objectContaining({ detail: 'Invalid state' }),
  );
  expect(exchangeSpy).not.toHaveBeenCalled();
});

test('auth/google clears the cookie, so a callback only works once', async () => {
  const { client, callback } = await setupGoogleLogin();

  const state = await startLogin(client);
  const response = await callback(client, state);

  await expect(response).toMatchResponse(201);
  expect(loginCookie(response)).toContain('Max-Age=0');

  await expect(await callback(client, state)).toMatchResponse(
    401,
    expect.objectContaining({ detail: 'Invalid state' }),
  );
});

test('auth/google clears the cookie when the login fails', async () => {
  const { client, exchangeSpy, callback } = await setupGoogleLogin();

  let state = await startLogin(client);
  let response = await client.get('/auth/google/callback?error=access_denied');

  expect(loginCookie(response)).toContain('Max-Age=0');
  await expect(await callback(client, state)).toMatchResponse(
    401,
    expect.objectContaining({ detail: 'Invalid state' }),
  );

  exchangeSpy.mockRejectedValue(new Error('invalid_grant'));
  state = await startLogin(client);
  response = await callback(client, state);

  await expect(response).toMatchResponse(
    401,
    expect.objectContaining({ detail: 'Invalid authorization code' }),
  );
  expect(loginCookie(response)).toContain('Max-Age=0');
});

test('auth/google still checks the state token when the cookie matches', async () => {
  const { client, exchangeSpy } = await setupGoogleLogin();

  const state = 'made-up-state';
  const hash = createHash('sha256').update(state).digest('base64url');
  const response = await client.get(
    `/auth/google/callback?code=123&scope=email openid profile&state=${state}`,
    { headers: { cookie: `google_login=${hash}.verifier` } },
  );

  await expect(response).toMatchResponse(
    401,
    expect.objectContaining({ detail: 'Invalid state' }),
  );
  expect(exchangeSpy).not.toHaveBeenCalled();
});

const html = { headers: { accept: 'text/html' } };

const callbackUrl = (state: string) =>
  `/auth/google/callback?code=123&scope=email openid profile&state=${state}`;

test.each([
  [undefined, '/'],
  ['/bookings/12?a=b&c=d', '/bookings/12?a=b&c=d'],
  ['//evil.example', '/'],
])('auth/google goes to next=%s after the login', async (next, expected) => {
  const { client } = await setupGoogleLogin({ sameSite: 'lax' });

  const state = await startLogin(client, next);
  const response = await client.get(callbackUrl(state), html);

  await expect(response).toMatchResponse(302);
  expect(response.headers.get('location')).toBe(expected);
});

test('auth/google goes on from a page of its own when the session cookie is strict', async () => {
  const { client } = await setupGoogleLogin();

  const state = await startLogin(client, '/bookings?a="><script>&c=d');
  const response = await client.get(callbackUrl(state), html);

  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toContain('text/html');
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(response.headers.getSetCookie().join()).toMatch(
    /access_token=[^;]+;.*SameSite=Strict/,
  );

  const url = '/bookings?a=%22%3E%3Cscript%3E&amp;c=d';

  await expect(response.text()).resolves.toBe(
    `<!doctype html><title>Logging in</title><meta http-equiv="refresh" content="0;url=${url}"><a href="${url}">Continue</a>`,
  );
});

test('auth/google keeps the longest next in the cookie', async () => {
  const { client } = await setupGoogleLogin({ sameSite: 'lax' });
  const next = `/${'a'.repeat(2047)}`;

  const response = await client.get(`/auth/google/login?next=${next}`);

  // Browsers drop a cookie that is longer
  expect(loginCookie(response)!.length).toBeLessThan(4096);

  const state = await startLogin(client, next);
  const { headers } = await client.get(callbackUrl(state), html);

  expect(headers.get('location')).toBe(next);
});

test('auth/google goes to the login page with next when the user says no', async () => {
  const { client } = await setupGoogleLogin({ loginUrl: '/login' });

  const fail = async (state: string) => {
    const response = await client.get(
      `/auth/google/callback?error=access_denied&state=${state}`,
      html,
    );

    await expect(response).toMatchResponse(302);

    return response.headers.get('location');
  };

  const state = await startLogin(client, '/bookings');

  await expect(fail(state)).resolves.toBe(
    '/login?error=google_login&next=%2Fbookings',
  );

  // Not the page of another login
  await startLogin(client, '/bookings');

  await expect(fail('other')).resolves.toBe('/login?error=google_login');
});
