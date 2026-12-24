import { randomUUID } from 'node:crypto';

import type * as ExpressExtras from '@devmoods/express-extras';

import { testIsolation } from '@devmoods/postgres/vitest';

import type * as JobsModule from '../api/jobs.js';

import { createApp } from './utils.js';

import { auth } from '../api/auth.js';
import { sendEmailJob } from '../api/jobs.js';
import { postgres } from '../api/setup.js';
import { createUser, getUserById } from '../api/users.js';

// Somebody makes an account with the address of another person, to get in
// when that person starts to use it.

type GoogleOptions = Parameters<typeof ExpressExtras.GoogleAuthProvider>[0];

const google = vi.hoisted(() => ({
  options: undefined as unknown as GoogleOptions,
}));

vi.mock('@devmoods/express-extras', async (importOriginal) => {
  const original = await importOriginal<typeof ExpressExtras>();
  return {
    ...original,
    GoogleAuthProvider: (options: GoogleOptions) => {
      google.options = options;
      return { setupRoutes() {} };
    },
  };
});

vi.mock('../api/jobs.js', async (importOriginal) => {
  const original = await importOriginal<typeof JobsModule>();
  return {
    ...original,
    sendEmailJob: { ...original.sendEmailJob, delay: vi.fn() },
  };
});

const isolate = testIsolation(postgres);

const createAccount = (isEmailVerified: boolean) =>
  createUser({
    name: 'Test User',
    email: `${randomUUID()}@example.com`,
    password: 'password',
    isEmailVerified,
  });

const logInWithGoogle = (email: string, googleId: string = randomUUID()) =>
  google.options.getOrCreateUserFromUserIdentifier(googleId, {
    email,
    fullName: 'Google User',
  });

const password = async (userId: string) => (await getUserById(userId)).password;

test(
  'Google makes a verified account, and finds it again',
  isolate.transaction(async () => {
    const googleId = randomUUID();
    const email = `${randomUUID()}@example.com`;

    const user = await logInWithGoogle(email, googleId);

    expect(user).toMatchObject({ email, googleId, isEmailVerified: true });
    expect(await logInWithGoogle(email, googleId)).toEqual(user);
  }),
);

test(
  'Google joins a verified account, which keeps its password',
  isolate.transaction(async () => {
    const account = await createAccount(true);
    const joined = await logInWithGoogle(account.email);

    expect(joined.id).toBe(account.id);
    expect(await password(account.id)).not.toBe('');
  }),
);

test(
  'Google takes over an account that is not verified',
  isolate.transaction(async () => {
    const app = await createApp();
    const account = await createAccount(false);
    const attacker = await app.visit(account);

    await expect(await attacker.get('/api/v1/auth/me')).toMatchResponse(200);

    const joined = await logInWithGoogle(account.email);

    expect(joined).toMatchObject({ id: account.id, isEmailVerified: true });
    await expect(await attacker.get('/api/v1/auth/me')).toMatchResponse(401);

    await attacker.post('/api/v1/auth/login', {
      email: account.email,
      password: 'password',
    });

    await expect(await attacker.get('/api/v1/auth/me')).toMatchResponse(401);
  }),
);

test(
  'a takeover that fails is done again by the next login',
  isolate.transaction(async () => {
    const app = await createApp();
    const account = await createAccount(false);
    const attacker = await app.visit(account);

    vi.spyOn(auth, 'endSessions').mockRejectedValueOnce(
      new Error('Redis is down'),
    );

    await expect(logInWithGoogle(account.email)).rejects.toThrow(
      'Redis is down',
    );
    expect(await getUserById(account.id)).toMatchObject({
      isEmailVerified: false,
      googleId: null,
    });

    await logInWithGoogle(account.email);

    await expect(await attacker.get('/api/v1/auth/me')).toMatchResponse(401);
  }),
);

test(
  'a new password from an email is kept',
  isolate.transaction(async () => {
    const app = await createApp();
    const account = await createAccount(false);
    const owner = await app.visit();

    await expect(
      await owner.post('/api/v1/auth/change-password', {
        token: await auth.createTemporaryToken(account, {
          purpose: 'password-reset',
        }),
        password: 'a new password',
      }),
    ).toMatchResponse(200);

    const newPassword = await password(account.id);
    await logInWithGoogle(account.email);

    expect(await password(account.id)).toBe(newPassword);
  }),
);

test(
  'a reset that fails halfway does not verify the account',
  isolate.transaction(async () => {
    const app = await createApp();
    const account = await createAccount(false);
    const attacker = await app.visit(account);
    const owner = await app.visit();
    const reset = async () =>
      owner.post('/api/v1/auth/change-password', {
        token: await auth.createTemporaryToken(account, {
          purpose: 'password-reset',
        }),
        password: 'a new password',
      });

    vi.spyOn(auth, 'endSessions').mockRejectedValueOnce(
      new Error('Redis is down'),
    );

    await expect(await reset()).toMatchResponse(500);
    expect((await getUserById(account.id)).isEmailVerified).toBe(false);

    await expect(await reset()).toMatchResponse(200);
    expect((await getUserById(account.id)).isEmailVerified).toBe(true);
    await expect(await attacker.get('/api/v1/auth/me')).toMatchResponse(401);
  }),
);

test(
  'a password is changed also when the email about it can not be sent',
  isolate.transaction(async () => {
    const account = await createAccount(true);
    const owner = await (await createApp()).visit();
    vi.mocked(sendEmailJob.delay).mockRejectedValueOnce(
      new Error('Faktory is down'),
    );

    await expect(
      await owner.post('/api/v1/auth/change-password', {
        token: await auth.createTemporaryToken(account, {
          purpose: 'password-reset',
        }),
        password: 'a new password',
      }),
    ).toMatchResponse(200);
  }),
);

test(
  'a login by email takes over an account that is not verified',
  isolate.transaction(async () => {
    const app = await createApp();
    const account = await createAccount(false);
    const attacker = await app.visit(account);
    const owner = await app.visit();

    const { jsonData } = await owner.post(
      '/api/v1/auth/passwordless/request-token',
      { email: account.email },
    );
    const subject = vi.mocked(sendEmailJob.delay).mock.lastCall![0]!.subject!;

    await expect(
      await owner.post('/api/v1/auth/passwordless/login', {
        type: 'otp',
        challengeId: (jsonData as { challengeId: string }).challengeId,
        otp: /\d{6}/.exec(subject)![0],
      }),
    ).toMatchResponse(201);

    await expect(await owner.get('/api/v1/auth/me')).toMatchResponse(
      200,
      expect.objectContaining({ id: account.id, isEmailVerified: true }),
    );
    await expect(await attacker.get('/api/v1/auth/me')).toMatchResponse(401);
    expect(await password(account.id)).toBe('');
  }),
);

test(
  'the links in the login email keep the page to go to',
  isolate.transaction(async () => {
    const app = await createApp();
    const account = await createAccount(true);
    const visitor = await app.visit();

    await visitor.post('/api/v1/auth/passwordless/request-token', {
      email: account.email,
      next: '/bookings?a=b',
    });
    const { message } = vi.mocked(sendEmailJob.delay).mock.lastCall![0]!;

    expect(message).toMatch(
      /\/auth\/magic-link\/[\w-]+\?next=%2Fbookings%3Fa%3Db\n/,
    );
    expect(message).toMatch(
      /\/otp\?challengeId=[\w-]+&next=%2Fbookings%3Fa%3Db\n/,
    );
  }),
);

test(
  'an ordinary login changes nothing',
  isolate.transaction(async () => {
    const account = await createAccount(false);
    const before = await password(account.id);
    await (await createApp()).visit(account);

    expect(await password(account.id)).toBe(before);
    expect((await getUserById(account.id)).isEmailVerified).toBe(false);
  }),
);

test(
  'login and emails are limited',
  isolate.transaction(async () => {
    const visitor = await (await createApp()).visit();
    const email = `${randomUUID()}@example.com`;

    for (const [path, max, status] of [
      ['login', 10, 401],
      ['reset', 5, 202],
    ] as const) {
      const send = () =>
        visitor.post(`/api/v1/auth/${path}`, { email, password: 'password' });

      for (let i = 0; i < max; i++) {
        await expect(await send()).toMatchResponse(status);
      }

      await expect(await send()).toMatchResponse(429);
    }

    // The limit for emails is shared
    await expect(
      await visitor.post('/api/v1/auth/passwordless/request-token', { email }),
    ).toMatchResponse(429);
  }),
);
