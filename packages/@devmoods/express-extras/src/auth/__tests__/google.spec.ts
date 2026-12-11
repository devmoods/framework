import { randomUUID } from 'node:crypto';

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
import { createTestClient } from '../../vitest/index.js';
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
  expect(response.headers.get('location')).toEqual(redirectUri);

  response = await client.get('/auth/google/callback?code=123');
  await expect(response).toMatchResponse(
    400,
    expect.objectContaining({ reason: 'Missing code, scope or state' }),
  );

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

  let state = await auth.createTemporaryToken(null);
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

  state = await auth.createTemporaryToken(null);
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

  state = await auth.createTemporaryToken(null);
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

  state = await auth.createTemporaryToken(null);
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

  state = await auth.createTemporaryToken(null);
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

  state = await auth.createTemporaryToken(null);
  response = await client.get(
    `/auth/google/callback?code=123&scope=email openid profile&state=${state}`,
  );

  if (accept === 'text/html') {
    await expect(response).toMatchResponse(302);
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
  const state = await auth.createTemporaryToken(null);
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
  const state = await auth.createTemporaryToken(null);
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
