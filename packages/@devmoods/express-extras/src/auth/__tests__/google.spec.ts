import { randomUUID } from 'node:crypto';

import express from 'express';
import request from 'supertest';

import {
  createAuth,
  GoogleAuthProvider,
  RedisTokenStorage,
} from '../../auth.js';
import { errorHandler } from '../../errors.js';
import { createExpressServer } from '../../listen.js';
import { after, before } from '../../middleware.js';
import { createRedis } from '../../redis.js';

interface User {
  id: string;
  email: string;
  name: string;
  googleIdentifier: string;
}

test('auth/google', async () => {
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

  const state = await auth.createTemporaryToken(null);

  const app = express();
  const server = createExpressServer(app);
  app.use(before({ csrf: false }));
  app.use('/auth', auth.createRouter());
  app.use(after());
  app.use(errorHandler());

  await server.start();

  const agent = request.agent(app);

  let response = await agent.get('/auth/google/login').send({});
  expect(response).toMatchResponse(302, expect.any(Object));
  expect(response.headers.location).toContain(
    'https://accounts.google.com/o/oauth2/v2/auth',
  );

  response = await agent.get('/auth/google/callback?error=failed').send();
  expect(response).toMatchResponse(302, {});
  expect(response.headers.location).toEqual(redirectUri);

  response = await agent.get('/auth/google/callback?code=123').send();
  expect(response).toMatchResponse(
    400,
    expect.objectContaining({ reason: 'Missing code, scope or state' }),
  );

  response = await agent
    .get('/auth/google/callback?code=123&scope=foo&state=456')
    .send();
  expect(response).toMatchResponse(
    400,
    expect.objectContaining({
      reason: 'Missing required scopes: openid, email, profile',
    }),
  );

  response = await agent
    .get('/auth/google/callback?code=123&scope=email openid profile&state=456')
    .send();
  expect(response).toMatchResponse(
    401,
    expect.objectContaining({
      detail: 'Invalid state',
    }),
  );

  response = await agent
    .get(
      `/auth/google/callback?code=123&scope=email openid profile&state=${state}`,
    )
    .send();
  expect(response).toMatchResponse(
    401,
    expect.objectContaining({
      detail: 'Invalid authorization code',
    }),
  );
});
