import express from 'express';
import request from 'supertest';

import { createAuth, RedisTokenStorage } from '../../auth.js';
import { errorHandler } from '../../errors.js';
import { createExpressServer } from '../../listen.js';
import { after, before } from '../../middleware.js';
import { DoesNotExistError } from '../../postgres.js';
import { createRedis } from '../../redis.js';
import { PasswordlessAuthProvider } from '../passwordless.js';

interface User {
  id: string;
  email: string;
  name: string;
}

const users = new Map<string, User>();
users.set('1', { id: '1', email: 'u1@example.com', name: 'User 1' });
users.set('2', { id: '2', email: 'u2@example.com', name: 'User 2' });

test('auth/passwordless', async () => {
  const redis = createRedis();
  await redis.connect();

  async function getUserByEmail(email: string) {
    for (const user of users.values()) {
      if (user.email === email) {
        return user;
      }
    }
    throw new DoesNotExistError(`User with email ${email} not found`);
  }

  async function getUserById(id: string) {
    for (const user of users.values()) {
      if (user.id === id) {
        return user;
      }
    }
    throw new DoesNotExistError(`User with id ${id} not found`);
  }

  const onLoginRequest = vi.fn();

  const provider = PasswordlessAuthProvider({
    getUserByEmail,
    getUserById,
    onLoginRequest,
  });

  const auth = createAuth({
    async getUserByToken(token) {
      return getUserByEmail(token.email);
    },
    providers: [provider],
    tokenStorage: new RedisTokenStorage(redis),
    filterUser: (user) => user,
  });

  const temporaryToken = await auth.createTemporaryToken({
    id: '1',
    email: 'test@example.com',
    name: 'Test',
  });

  expect(temporaryToken).toHaveLength(172);

  await auth.verifyTemporaryToken(temporaryToken, {
    id: '1',
    email: 'test@example.com',
    name: 'Test',
  });

  const app = express();
  const server = createExpressServer(app);
  app.use(before({ csrf: false }));
  app.use('/auth', auth.createRouter());
  app.use(after());
  app.use(errorHandler());

  await server.start();

  const agent = request.agent(app);

  let response = await agent.post('/auth/passwordless/request-token').send({
    email: 'u1@example.com',
  });
  expect(response.status).toEqual(202);

  await request(app).post('/auth/passwordless/request-token').send({
    email: 'u2@example.com',
  });

  const token = onLoginRequest.mock.calls[0][1];

  // This is legit
  response = await agent
    .post(`/auth/passwordless/login/${token}`)
    .set('Accept', 'application/json');

  expect(response.body).toEqual({ token: expect.any(String) });
  expect(response.status).toEqual(200);

  // Try to re-use token, this should not be possible
  response = await agent.post(`/auth/passwordless/login/${token}`);

  expect(response.body).toEqual(
    expect.objectContaining({ detail: 'Invalid token' }),
  );
  expect(response.status).toEqual(401);
});
