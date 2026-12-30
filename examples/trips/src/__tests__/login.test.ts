import { randomUUID } from 'node:crypto';

import { type SendEmailOptions } from '@devmoods/express-extras';
import { testIsolation } from '@devmoods/postgres/vitest';

import { createApp, createUser, takeEmails } from './utils.js';

import { changeEmailRateLimits } from '../api/index.js';
import { type Session } from '../api/sessions.js';
import { postgres } from '../api/setup.js';
import { getUserById, type User } from '../api/users.js';

const isolate = testIsolation(postgres);

const requestCode = '/api/v1/auth/passwordless/request-token';
const logIn = '/api/v1/auth/passwordless/login';
const requestEmailChange = '/api/v1/auth/change-email-request';
const changeEmail = '/api/v1/auth/change-email';

// Only here: test files run at the same time, with the same Redis.
beforeEach(async () => {
  for (const limit of changeEmailRateLimits) {
    await limit.clearAll();
  }
});

test(
  'the first login makes the account',
  isolate.transaction(async () => {
    const device = await (await createApp()).open();
    const email = `${randomUUID()}@example.com`;

    const response = await device.post<{ challengeId: string }>(requestCode, {
      email: `  ${email.toUpperCase()} `,
    });

    await expect(response).toMatchResponse(202);

    const emails = await takeEmails();

    expect(emails).toEqual([expect.objectContaining({ to: email })]);

    const { challengeId } = response.jsonData!;
    const otp = /\d{6}/.exec(emails[0]!.subject!)![0];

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

    const [sent] = await takeEmails();
    const token = /\/login\/(\S+)/.exec(sent!.message)![1];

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
    expect(await takeEmails()).toEqual([]);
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
    expect(await takeEmails()).toHaveLength(5);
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

test(
  'a user can log out other devices',
  isolate.transaction(async () => {
    const app = await createApp();
    const user = await createUser();
    const phone = await app.open(user);
    const laptop = await app.open(user);
    const tablet = await app.open(user);
    const stranger = await app.open(await createUser());
    const me = '/api/v1/auth/me';

    const { jsonData } = await phone.get<Session[]>('/api/v1/sessions');

    expect(jsonData!.map(({ isCurrent }) => isCurrent)).toEqual([
      false,
      false,
      true,
    ]);

    const [tabletSession] = jsonData!;
    const endTablet = `/api/v1/sessions/${tabletSession!.id}`;

    // Not the session of somebody else
    await expect(await stranger.delete(endTablet)).toMatchResponse(204);
    await expect(await tablet.get(me)).toMatchResponse(200);

    await expect(await phone.delete(endTablet)).toMatchResponse(204);
    await expect(await tablet.get(me)).toMatchResponse(401);
    await expect(await laptop.get(me)).toMatchResponse(200);

    await expect(await phone.delete('/api/v1/sessions')).toMatchResponse(204);
    await expect(await laptop.get(me)).toMatchResponse(401);
    await expect(await phone.get('/api/v1/sessions')).toMatchResponse(200, [
      jsonData![2],
    ]);
    await expect(
      await (await app.open()).get('/api/v1/sessions'),
    ).toMatchResponse(401);
  }),
);

const getCode = (emails: SendEmailOptions[], to: string) =>
  /\d{6}/.exec(emails.find((email) => email.to === to)!.subject!)![0];

test(
  'a user can change email with a code from both addresses',
  isolate.transaction(async () => {
    const app = await createApp();
    const user = await createUser();
    const device = await app.open(user);
    const otherDevice = await app.open(user);
    const email = `${randomUUID()}@example.com`;

    const response = await device.post<{ challengeId: string }>(
      requestEmailChange,
      { email: ` ${email.toUpperCase()} ` },
    );

    await expect(response).toMatchResponse(202);

    const { challengeId } = response.jsonData!;
    const emails = await takeEmails();
    const currentEmailOtp = getCode(emails, user.email);
    const newEmailOtp = getCode(emails, email);

    await expect(
      await device.post(changeEmail, {
        challengeId,
        currentEmailOtp: newEmailOtp,
        newEmailOtp: currentEmailOtp,
      }),
    ).toMatchResponse(400);
    await expect(await device.get('/api/v1/auth/me')).toMatchResponse(
      200,
      user,
    );

    await expect(
      await device.post(changeEmail, {
        challengeId,
        currentEmailOtp,
        newEmailOtp,
      }),
    ).toMatchResponse(201);

    expect(await getUserById(user.id)).toEqual({ ...user, email });
    await expect(await otherDevice.get('/api/v1/auth/me')).toMatchResponse(401);
  }),
);

test(
  'the answer does not tell that the new email has an account',
  isolate.transaction(async () => {
    const user = await createUser();
    const other = await createUser();
    const device = await (await createApp()).open(user);

    await expect(
      await device.post(requestEmailChange, { email: other.email }),
    ).toMatchResponse(202, { challengeId: expect.any(String) });

    const emails = await takeEmails();

    // The user gets the same email as always
    expect(getCode(emails, user.email)).toHaveLength(6);

    const toOther = emails.filter(({ to }) => to === other.email);

    expect(toOther).toEqual([
      expect.objectContaining({
        subject: 'You already have an account in Sekk',
        message: expect.not.stringMatching(/\d{6}/),
      }),
    ]);
  }),
);

test(
  'an email change needs an email and a login, and has a limit',
  isolate.transaction(async () => {
    const app = await createApp();
    const device = await app.open(await createUser());

    await expect(
      await (await app.open()).post(requestEmailChange, { email: 'a@b.no' }),
    ).toMatchResponse(401);
    await expect(
      await device.post(requestEmailChange, { email: 'nobody' }),
    ).toMatchResponse(400);
    expect(await takeEmails()).toEqual([]);

    // A new address each time, so it is the limit for the user
    for (let i = 0; i < 4; i++) {
      await expect(
        await device.post(requestEmailChange, {
          email: `${randomUUID()}@example.com`,
        }),
      ).toMatchResponse(202);
    }

    await expect(
      await device.post(requestEmailChange, {
        email: `${randomUUID()}@example.com`,
      }),
    ).toMatchResponse(429);
  }),
);
