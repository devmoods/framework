import { randomUUID } from 'node:crypto';

import express from 'express';
import { OAuth2Client } from 'google-auth-library';

import {
  createAccessToken,
  createAuth,
  GoogleAuthProvider,
  RedisTokenStorage,
} from '../../auth.js';
import { errorHandler } from '../../errors.js';
import { createExpressServer } from '../../listen.js';
import { after, before } from '../../middleware.js';
import { createRedis } from '../../redis.js';
import { createTestClient } from '../../vitest/index.js';

interface User {
  id: string;
  email: string;
  name: string;
  googleIdentifier: string;
}

test.each(['application/json', 'text/html'])('auth/google', async (accept) => {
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

  const app = express();
  const server = createExpressServer(app);
  app.use(before({ csrf: false }));
  app.use('/auth', auth.createRouter());
  app.use(after());
  app.use(errorHandler());

  const client = await createTestClient(server, {
    headers: { accept },
  });

  let response = await client.get('/auth/google/login');
  expect(response).toMatchResponse(302);
  expect(response.headers.get('location')).toContain(
    'https://accounts.google.com/o/oauth2/v2/auth',
  );

  response = await client.get('/auth/google/callback?error=failed');
  expect(response).toMatchResponse(302);
  expect(response.headers.get('location')).toEqual(redirectUri);

  response = await client.get('/auth/google/callback?code=123');
  expect(response).toMatchResponse(
    400,
    expect.objectContaining({ reason: 'Missing code, scope or state' }),
  );

  response = await client.get(
    '/auth/google/callback?code=123&scope=foo&state=456',
  );

  expect(response).toMatchResponse(
    400,
    expect.objectContaining({
      reason: 'Missing required scopes: openid, email, profile',
    }),
  );

  response = await client.get(
    '/auth/google/callback?code=123&scope=email openid profile&state=456',
  );

  expect(response).toMatchResponse(
    401,
    expect.objectContaining({
      detail: 'Invalid state',
    }),
  );

  vi.spyOn(OAuth2Client.prototype, 'getToken').mockRejectedValue(
    new Error('test'),
  );

  let state = await auth.createTemporaryToken(null);
  response = await client.get(
    `/auth/google/callback?code=123&scope=email openid profile&state=${state}`,
  );

  expect(response).toMatchResponse(
    401,
    expect.objectContaining({
      detail: 'Invalid authorization code',
    }),
  );

  vi.spyOn(OAuth2Client.prototype, 'getToken').mockResolvedValue({
    tokens: { id_token: (await createAccessToken({})).token },
  } as any);

  vi.spyOn(OAuth2Client.prototype, 'verifyIdToken').mockResolvedValue({
    getPayload() {
      return null;
    },
  } as any);

  state = await auth.createTemporaryToken(null);
  response = await client.get(
    `/auth/google/callback?code=123&scope=email openid profile&state=${state}`,
  );
  expect(response).toMatchResponse(
    401,
    expect.objectContaining({
      detail: 'Token from Google contains invalid payload',
    }),
  );

  vi.spyOn(OAuth2Client.prototype, 'getToken').mockResolvedValue({
    tokens: { id_token: null },
  } as any);

  vi.spyOn(OAuth2Client.prototype, 'verifyIdToken').mockResolvedValue({
    getPayload() {
      return {
        sub: '123',
        name: 'Test',
        email: 'test@example.com',
        email_verified: true,
      };
    },
  } as any);

  state = await auth.createTemporaryToken(null);
  response = await client.get(
    `/auth/google/callback?code=123&scope=email openid profile&state=${state}`,
  );

  expect(response).toMatchResponse(
    401,
    expect.objectContaining({
      detail: 'Invalid id token',
    }),
  );

  vi.spyOn(OAuth2Client.prototype, 'getToken').mockResolvedValue({
    tokens: { id_token: (await createAccessToken({})).token },
  } as any);

  vi.spyOn(OAuth2Client.prototype, 'verifyIdToken').mockResolvedValue({
    getPayload() {
      return {
        name: 'Test',
        email: 'test@example.com',
        email_verified: true,
      };
    },
  } as any);

  state = await auth.createTemporaryToken(null);
  response = await client.get(
    `/auth/google/callback?code=123&scope=email openid profile&state=${state}`,
  );
  expect(response).toMatchResponse(
    401,
    expect.objectContaining({
      detail: 'Token from Google is missing subject',
    }),
  );

  vi.spyOn(OAuth2Client.prototype, 'verifyIdToken').mockResolvedValue({
    getPayload() {
      return {
        sub: '123',
        name: 'Test',
        email: 'test@example.com',
        email_verified: false,
      };
    },
  } as any);

  state = await auth.createTemporaryToken(null);
  response = await client.get(
    `/auth/google/callback?code=123&scope=email openid profile&state=${state}`,
  );
  expect(response).toMatchResponse(
    401,
    expect.objectContaining({
      detail: 'Token from Google contains unverified email',
    }),
  );

  vi.spyOn(OAuth2Client.prototype, 'verifyIdToken').mockResolvedValue({
    getPayload() {
      return {
        sub: '123',
        name: 'Test',
        email: 'test@example.com',
        email_verified: true,
      };
    },
  } as any);

  state = await auth.createTemporaryToken(null);
  response = await client.get(
    `/auth/google/callback?code=123&scope=email openid profile&state=${state}`,
  );

  if (accept === 'application/json') {
    expect(response).toMatchResponse(
      201,
      expect.objectContaining({
        token: expect.any(String),
      }),
    );
  } else if (accept === 'text/html') {
    expect(response).toMatchResponse(302);
  }
});

test('auth/google validates hosted domain when configured', async () => {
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

  const app = express();
  const server = createExpressServer(app);
  app.use(before({ csrf: false }));
  app.use('/auth', auth.createRouter());
  app.use(after());
  app.use(errorHandler());

  vi.spyOn(OAuth2Client.prototype, 'getToken').mockResolvedValue({
    tokens: { id_token: (await createAccessToken({})).token },
  } as any);

  vi.spyOn(OAuth2Client.prototype, 'verifyIdToken').mockResolvedValue({
    getPayload() {
      return {
        sub: '123',
        name: 'Test',
        email: 'test@example.com',
        email_verified: true,
        hd: 'other.example.com',
      };
    },
  } as any);

  const client = await createTestClient(server, {
    headers: { accept: 'application/json' },
  });
  const state = await auth.createTemporaryToken(null);
  const response = await client.get(
    `/auth/google/callback?code=123&scope=email openid profile&state=${state}`,
  );

  expect(response).toMatchResponse(
    401,
    expect.objectContaining({
      detail: 'Token from Google contains invalid hosted domain',
    }),
  );
});

test('auth/google defaults missing name to empty string', async () => {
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

  const app = express();
  const server = createExpressServer(app);
  app.use(before({ csrf: false }));
  app.use('/auth', auth.createRouter());
  app.use(after());
  app.use(errorHandler());

  vi.spyOn(OAuth2Client.prototype, 'getToken').mockResolvedValue({
    tokens: { id_token: (await createAccessToken({})).token },
  } as any);

  vi.spyOn(OAuth2Client.prototype, 'verifyIdToken').mockResolvedValue({
    getPayload() {
      return {
        sub: '123',
        email: 'test@example.com',
        email_verified: true,
      };
    },
  } as any);

  const client = await createTestClient(server, {
    headers: { accept: 'application/json' },
  });
  const state = await auth.createTemporaryToken(null);
  const response = await client.get(
    `/auth/google/callback?code=123&scope=email openid profile&state=${state}`,
  );

  expect(response).toMatchResponse(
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
