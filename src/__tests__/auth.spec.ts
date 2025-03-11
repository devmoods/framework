import express from 'express';
import request from 'supertest';

import {
  EmailAndPasswordAuthProvider,
  RedisTokenStorage,
  checkIfPasswordsMatch,
  createAuth,
  createAccessToken,
  decodeAccessToken,
  extractAccessTokenFromRequest,
  hashPassword,
} from '../auth.js';
import { BadRequest, errorHandler } from '../errors.js';
import { after, before, route } from '../middleware.js';
import { DoesNotExistError } from '../postgres.js';
import { createRedis } from '../redis.js';

test('app with auth', { timeout: 10000 }, async () => {
  const onPasswordResetRequest = vi.fn();
  const onPasswordChanged = vi.fn();
  const onEmailVerificationRequest = vi.fn();
  const onEmailVerified = vi.fn();

  const app = express();
  const redis = createRedis();
  await redis.connect();

  interface User {
    id: string;
    email: string;
    password: string;
    permissions: string[];
  }

  const users = new Map<string, User>();
  for (let i = 0; i < 5; i++) {
    const email = `u${i}@example.com`;
    users.set(email, {
      id: `${i}`,
      email,
      password: await hashPassword('123456'),
      permissions: ['test'],
    });
  }

  async function getUserByEmail(email: string) {
    const user = users.get(email);
    if (user == null) {
      throw new DoesNotExistError(`User with email ${email} not found`);
    }
    return user;
  }

  async function getUserById(id: string) {
    for (const user of users.values()) {
      if (user.id === id) {
        return user;
      }
    }
    throw new DoesNotExistError(`User with id ${id} not found`);
  }

  const filterUser = (user: User) => {
    const { password, ...rest } = user;
    return rest;
  };

  const auth = createAuth<User>({
    getUserById,
    tokenStorage: new RedisTokenStorage(redis, `test-${Date.now()}`),
    providers: [
      EmailAndPasswordAuthProvider({
        async login(email, verifyPassword) {
          const user = await getUserByEmail(email);
          await verifyPassword(user.password);
          return user;
        },
        onPasswordResetRequest,
        onPasswordChanged,
        onEmailVerificationRequest,
        onEmailVerified,
      }),
    ],
    filterUser,
  });

  app.use(before({ cookies: true }));
  app.use('/auth', auth.createRouter());
  app.use(
    '/test',
    auth.middleware(false),
    route(() => {
      const user = auth.useCurrentUser();
      return { loggedIn: user != null };
    }),
  );

  app.use(
    '/test-2',
    auth.middleware({
      isAuthorized: (user) => user.email === 'u1@example.com',
    }),
    route(() => {
      const user = auth.useCurrentUser();
      return { loggedIn: user != null };
    }),
  );
  app.use(after());
  app.use(errorHandler());

  const agent = request.agent(app).set('Accept', 'application/json');

  await expect(auth.createTemporaryToken({} as User)).rejects.toThrow();

  let response = await agent.get('/auth/me');
  expect(response.status).toEqual(401);

  response = await agent.post('/auth/login').send({});
  expect(response.status).toEqual(400);

  response = await agent.post('/auth/verify-email-request').send({
    email: 'u1@example.com',
  });
  expect(response.status).toEqual(202);

  expect(onEmailVerificationRequest).toHaveBeenCalledWith(
    users.get('u1@example.com'),
    expect.any(String),
  );

  const emailVerificationToken = onEmailVerificationRequest.mock.calls[0][1];

  response = await agent.post('/auth/verify-email').send({
    email: 'u2@example.com',
    token: emailVerificationToken,
  });
  expect(response.status).toEqual(401);
  expect(response.body).toEqual(
    expect.objectContaining({
      detail: 'Invalid token',
    }),
  );

  response = await agent.post('/auth/verify-email').send({
    email: 'u1@example.com',
    token: emailVerificationToken,
  });
  expect(response.status).toEqual(200);

  // Try to re-use token, this should not be possible
  response = await agent.post('/auth/verify-email').send({
    email: 'u1@example.com',
    token: emailVerificationToken,
  });
  expect(response.status).toEqual(401);
  expect(response.body).toEqual(
    expect.objectContaining({
      detail: 'Invalid token',
    }),
  );

  expect(onEmailVerified).toHaveBeenCalledWith(users.get('u1@example.com'));

  response = await agent.post('/auth/login').send({
    email: 'invalid@example.com',
    password: '123456',
  });
  expect(response.status).toEqual(401);
  expect(response.body).toEqual(
    expect.objectContaining({
      detail: 'User with email invalid@example.com not found',
    }),
  );

  let token: string = '';
  response = await agent.post('/auth/login').send({
    email: 'u1@example.com',
    password: '123456',
  });
  expect(response.status).toEqual(201);
  expect(response.body).toEqual(
    expect.objectContaining({
      token: expect.any(String),
    }),
  );
  token = response.body.token;

  response = await request(app).get('/auth/token/refresh');
  expect(response.status).toEqual(401);
  expect(response.body).toEqual(expect.objectContaining({}));

  response = await request(app)
    .get('/auth/token/refresh')
    .set('Authorization', `Bearer ${token}`);
  expect(response.status).toEqual(200);
  expect(response.body).toEqual(
    expect.objectContaining({
      token: expect.any(String),
      user: { id: '1', email: 'u1@example.com', permissions: ['test'] },
    }),
  );

  response = await request(app)
    .get('/auth/me')
    .set('Authorization', `Bearer ${token}`);
  expect(response.status).toEqual(200);
  expect(response.body).toEqual(
    expect.objectContaining({
      id: '1',
      email: 'u1@example.com',
      permissions: ['test'],
    }),
  );

  response = await request(app)
    .get('/auth/me')
    // Should work without 'Bearer' as well
    .set('Authorization', `${token}`);
  expect(response.status).toEqual(200);
  expect(response.body).toEqual(
    expect.objectContaining({
      id: '1',
      email: 'u1@example.com',
      permissions: ['test'],
    }),
  );

  response = await request(app)
    .get('/auth/me')
    .set('Authorization', `ILLEGAL ${token}`)
    .set('Accept', 'application/json');

  expect(response.status).toEqual(401);
  expect(response.body).toEqual(expect.objectContaining({}));

  response = await request(app)
    .get('/auth/me')
    .set('Cookie', `access_token=${token}`)
    .set('Accept', 'application/json');
  expect(response.status).toEqual(200);
  expect(response.body).toEqual(
    expect.objectContaining({
      id: '1',
      email: 'u1@example.com',
      permissions: ['test'],
    }),
  );

  response = await request(app)
    .get('/test')
    .set('Authorization', `Bearer ${token}`);
  expect(response.status).toEqual(200);
  expect(response.body).toEqual(expect.objectContaining({ loggedIn: true }));

  response = await request(app)
    .get('/test')
    .set('Authorization', `Bearer very invalid token`);
  expect(response.status).toEqual(200);
  expect(response.body).toEqual(expect.objectContaining({ loggedIn: false }));

  response = await request(app)
    .get('/test-2')
    .set('Authorization', `Bearer ${token}`);
  expect(response.status).toEqual(200);
  expect(response.body).toEqual(expect.objectContaining({ loggedIn: true }));

  response = await request(app)
    .post('/auth/reset')
    .send({ email: 'invalid@example.com' })
    .set('Accept', 'application/json');
  expect(response.status).toEqual(202);
  expect(response.body).toEqual(expect.objectContaining({}));

  response = await request(app)
    .post('/auth/reset')
    .send({ email: 'invalid@example.com' })
    .set('Accept', 'application/json');
  expect(response.status).toEqual(202);
  expect(response.body).toEqual(expect.objectContaining({}));

  response = await request(app)
    .post('/auth/reset')
    .send({ email: 'invalid@example.com' })
    .set('Accept', 'application/json');
  expect(response.status).toEqual(202);
  expect(response.body).toEqual(expect.objectContaining({}));

  response = await request(app)
    .post('/auth/reset')
    .send({ email: 'invalid@example.com' })
    .set('Accept', 'application/json');
  expect(response.status).toEqual(202);
  expect(response.body).toEqual(expect.objectContaining({}));

  response = await request(app)
    .post('/auth/reset')
    .send({ email: 'invalid@example.com' })
    .set('Accept', 'application/json');
  expect(response.status).toEqual(202);
  expect(response.body).toEqual(expect.objectContaining({}));

  response = await request(app)
    .post('/auth/reset')
    .send({ email: 'u1@example.com' })
    .set('Accept', 'application/json');
  expect(response.status).toEqual(202);
  expect(response.body).toEqual(expect.objectContaining({}));

  expect(onPasswordResetRequest).toHaveBeenCalledWith(
    users.get('u1@example.com'),
    expect.any(String),
  );

  const passwordResetToken = onPasswordResetRequest.mock.calls[0][1];
  expect(passwordResetToken).toEqual(expect.any(String));

  response = await request(app)
    .get(
      `/auth/reset/b1e5aef252116c3696f16239be12ef5c81753ebce602b4c1c60711d2d62c60771231`,
    )
    .set('Accept', 'application/json');
  expect(response.status).toEqual(404);
  expect(response.body).toEqual(expect.objectContaining({}));

  response = await request(app)
    .get(`/auth/reset/${passwordResetToken}`)
    .set('Accept', 'application/json');
  expect(response.status).toEqual(200);
  expect(response.body).toEqual(expect.objectContaining({}));

  response = await request(app)
    .post('/auth/change-password')
    .send({
      password: '87654321',
      token: passwordResetToken,
    })
    .set('Accept', 'application/json');
  expect(response.status).toEqual(200);
  expect(response.body).toEqual(expect.objectContaining({}));

  expect(onPasswordChanged).toHaveBeenCalledWith(
    users.get('u1@example.com'),
    expect.any(String),
    {
      ip: expect.any(String),
      userAgent: expect.any(String),
    },
  );

  response = await request(app)
    .post('/auth/change-password')
    .send({
      password: '87654321',
      token: passwordResetToken,
    })
    .set('Accept', 'application/json');
  expect(response.status).toEqual(401);
  expect(response.body).toEqual(
    expect.objectContaining({
      detail: 'Invalid token',
    }),
  );

  response = await request(app)
    .get('/auth/logout')
    .set('Authorization', `Bearer ${token}`)
    .set('Accept', 'application/json');
  expect(response.status).toEqual(302);
  expect(response.headers['set-cookie'][0]).toEqual(expect.any(String));

  response = await request(app).get('/auth/logout');
  expect(response.status).toEqual(302);

  response = await request(app)
    .get('/auth/me')
    .set('Authorization', `Bearer ${token}`)
    .set('Accept', 'application/json');
  expect(response.status).toEqual(401);
  expect(response.body).toEqual(expect.objectContaining({}));
});

test('createAccessToken()', async () => {
  vi.useFakeTimers();
  const first = createAccessToken({});
  vi.advanceTimersByTime(1000);
  const second = createAccessToken({});

  expect(first).not.toEqual(second);
  vi.useRealTimers();
});

test('decodeAccessToken()', () => {
  const { token } = createAccessToken({ foo: 'bar' });
  expect(decodeAccessToken(token)).toEqual({
    exp: expect.any(Number),
    foo: 'bar',
    iat: expect.any(Number),
    v: '1',
  });
});

test('decodeAccessToken() wrong secret', () => {
  const { token } = createAccessToken({ foo: 'bar' }, '1', 'f00');
  expect(() => decodeAccessToken(token, 'b4r')).toThrow(
    'Failed to decode auth token: invalid signature',
  );
});

test('checkIfPasswordsMatch()', async () => {
  const bcryptHash = await hashPassword('123456', false);
  expect(bcryptHash.startsWith('$2')).toEqual(true);

  await expect(checkIfPasswordsMatch(bcryptHash, '12345')).rejects.toThrow(
    'Passwords do not match',
  );

  await expect(checkIfPasswordsMatch('', '12345')).rejects.toThrow(
    'User has no defined password',
  );

  await expect(checkIfPasswordsMatch(bcryptHash, '123456')).resolves.toMatch(
    /^\$argon2id\$(.+)/,
  );

  const argon2idHash = await checkIfPasswordsMatch(bcryptHash, '123456');
  await expect(checkIfPasswordsMatch(argon2idHash, '12345')).rejects.toThrow(
    'Passwords do not match',
  );
});

test('extractAccessTokenFromRequest()', async () => {
  const app = express();
  app.get(
    '/auth-header',
    route(async (req) => {
      try {
        return [
          200,
          {
            token: extractAccessTokenFromRequest(req),
          },
        ];
      } catch (error: any) {
        throw BadRequest(`invalid token: ${error.message}`);
      }
    }),
  );

  let response = await request(app).get('/auth-header');
  expect(response.status).toEqual(200);
  expect(response.body).toEqual({ token: null });

  response = await request(app)
    .get('/auth-header')
    .set('Authorization', 'RandomToken');
  expect(response.status).toEqual(200);
  expect(response.body).toEqual({ token: 'RandomToken' });

  response = await request(app)
    .get('/auth-header')
    .set('Authorization', 'Bearer RandomToken');
  expect(response.status).toEqual(200);
  expect(response.body).toEqual({ token: 'RandomToken' });

  response = await request(app)
    .get('/auth-header')
    .set('Authorization', 'Invalid RandomToken');
  expect(response.status).toEqual(400);
});
