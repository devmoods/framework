import { randomUUID } from 'node:crypto';

import { testIsolation } from '@devmoods/postgres/vitest';

import type * as JobsModule from '../api/jobs.js';

import { createApp, createUser } from './utils.js';

import { loginRateLimits } from '../api/index.js';
import { sendEmailJob } from '../api/jobs.js';
import { postgres } from '../api/setup.js';
import { type User } from '../api/users.js';

vi.mock('../api/jobs.js', async (importOriginal) => {
  const original = await importOriginal<typeof JobsModule>();
  return {
    ...original,
    sendEmailJob: { ...original.sendEmailJob, delay: vi.fn() },
  };
});

const isolate = testIsolation(postgres);

const requestCode = '/api/v1/auth/passwordless/request-token';
const logIn = '/api/v1/auth/passwordless/login';

// Only here: test files run at the same time, with the same Redis.
beforeEach(async () => {
  for (const limit of loginRateLimits) {
    await limit.clearAll();
  }
});

const sentEmails = () =>
  vi.mocked(sendEmailJob.delay).mock.calls.map(([email]) => email!);

test(
  'the first login makes the account',
  isolate.transaction(async () => {
    const device = await (await createApp()).open();
    const email = `${randomUUID()}@example.com`;

    const response = await device.post<{ challengeId: string }>(requestCode, {
      email: `  ${email.toUpperCase()} `,
    });

    await expect(response).toMatchResponse(202);
    expect(sentEmails()).toEqual([expect.objectContaining({ to: email })]);

    const { challengeId } = response.jsonData!;
    const otp = /\d{6}/.exec(sentEmails()[0]!.subject!)![0];

    const wrong = otp === '123456' ? '654321' : '123456';

    await expect(
      await device.post(logIn, { type: 'otp', challengeId, otp: wrong }),
    ).toMatchResponse(401);
    await expect(await device.get('/api/v1/auth/me')).toMatchResponse(401);

    await expect(
      await device.post(logIn, { type: 'otp', challengeId, otp }),
    ).toMatchResponse(201);
    await expect(await device.get('/api/v1/auth/me')).toMatchResponse(
      200,
      expect.objectContaining({ email, name: email.split('@')[0] }),
    );
    // The code works once
    await expect(
      await device.post(logIn, { type: 'otp', challengeId, otp }),
    ).toMatchResponse(401);
  }),
);

test(
  'the link in the email logs in too',
  isolate.transaction(async () => {
    const device = await (await createApp()).open();
    const user = await createUser();
    await device.post(requestCode, { email: user.email });

    const token = /\/login\/(\S+)/.exec(sentEmails()[0]!.message)![1];

    await expect(
      await device.post(logIn, { type: 'token', token }),
    ).toMatchResponse(201);
    await expect(await device.get('/api/v1/auth/me')).toMatchResponse(
      200,
      user,
    );
  }),
);

test(
  'what is not an email gets no email',
  isolate.transaction(async () => {
    const device = await (await createApp()).open();

    await expect(
      await device.post(requestCode, { email: 'nobody' }),
    ).toMatchResponse(202);
    expect(sentEmails()).toEqual([]);
  }),
);

test(
  'one address only gets some emails',
  isolate.transaction(async () => {
    const device = await (await createApp()).open();
    const email = `${randomUUID()}@example.com`;

    for (let i = 0; i < 5; i++) {
      await expect(await device.post(requestCode, { email })).toMatchResponse(
        202,
      );
    }

    await expect(
      await device.post(requestCode, { email: email.toUpperCase() }),
    ).toMatchResponse(429);
    expect(sentEmails()).toHaveLength(5);
  }),
);

test(
  'PUT /api/v1/profile changes the name',
  isolate.transaction(async () => {
    const app = await createApp();
    const user = await createUser();
    const device = await app.open(user);

    await expect(
      await device.put<User>('/api/v1/profile', { name: ' Kari ' }),
    ).toMatchResponse(200, { ...user, name: 'Kari' });
    await expect(
      await device.put('/api/v1/profile', { name: '  ' }),
    ).toMatchResponse(400);
    await expect(
      await (await app.open()).put('/api/v1/profile', { name: 'Kari' }),
    ).toMatchResponse(401);
  }),
);
