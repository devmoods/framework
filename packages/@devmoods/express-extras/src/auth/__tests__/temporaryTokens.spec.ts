import { createHash, randomUUID } from 'node:crypto';

import {
  EmailAndPasswordAuthProvider,
  GoogleAuthProvider,
  MemoryTokenStorage,
  PasswordlessAuthProvider,
  createAuth,
} from '../../auth.js';
import { errorHandler } from '../../errors.js';
import { impress } from '../../listen.js';
import { after, before } from '../../middleware.js';
import { createTestClient } from '../../vitest/index.js';
import * as googleClient from '../google-client.js';

const user = { id: randomUUID(), email: 'u@example.com' };

async function setup() {
  const onPasswordResetRequest = vi.fn();
  const onEmailVerificationRequest = vi.fn();
  const onLoginRequest = vi.fn();

  const auth = createAuth({
    getUserById: async () => user,
    filterUser: (u) => u,
    tokenStorage: new MemoryTokenStorage(),
    providers: [
      EmailAndPasswordAuthProvider({
        login: async () => user,
        onPasswordResetRequest,
        onEmailVerificationRequest,
      }),
      PasswordlessAuthProvider({
        getUserByEmail: async () => user,
        onLoginRequest,
      }),
      GoogleAuthProvider({
        redirectUri: 'http://localhost',
        getOrCreateUserFromUserIdentifier: async () => user,
      }),
    ],
  });

  vi.spyOn(googleClient, 'exchangeGoogleAuthorizationCode').mockRejectedValue(
    new Error('Google is not called in tests'),
  );

  const app = impress();
  app.use(before({ csrf: false }));
  app.use('/auth', auth.createRouter());
  app.use(after());
  app.use(errorHandler());

  const client = await createTestClient(app);
  const post = (path: string, body: object) =>
    client.post(`/auth${path}`, { body: JSON.stringify(body) });

  const { email } = user;

  /** Get a token from the provider */
  const request = {
    'password-reset': async () => {
      await post('/reset', { email });
      return onPasswordResetRequest.mock.lastCall![1] as string;
    },
    'verify-email': async () => {
      await post('/verify-email-request', { email });
      return onEmailVerificationRequest.mock.lastCall![1] as string;
    },
    'passwordless-login': async () => {
      await post('/passwordless/request-token', { email });
      return onLoginRequest.mock.lastCall![2] as string;
    },
    'google-login': async () => {
      const response = await client.get('/auth/google/login');
      const location = new URL(response.headers.get('location')!);
      return location.searchParams.get('state')!;
    },
  };

  /** Use a token. Resolves to `true` if it was accepted. */
  const use = {
    'password-reset': async (token: string) =>
      (await post('/change-password', { token, password: 'new password' }))
        .status === 200,
    'verify-email': async (token: string) =>
      (await post('/verify-email', { token, email })).status === 200,
    'passwordless-login': async (token: string) =>
      (await post('/passwordless/login', { type: 'token', token })).status ===
      201,
    'google-login': async (token: string) => {
      // Like the browser that started the login, so only the token is tested.
      const hash = createHash('sha256').update(token).digest('base64url');
      await client.cookieJar.setCookie(
        `google_login=${hash}.verifier`,
        'http://localhost/',
      );
      const response = await client.get<{ detail: string }>(
        `/auth/google/callback?code=123&scope=email openid profile&state=${token}`,
      );

      expect(response.status).toBe(401);

      return response.jsonData!.detail !== 'Invalid state';
    },
  };

  return { auth, request, use };
}

const purposes = [
  'password-reset',
  'verify-email',
  'passwordless-login',
  'google-login',
] as const;

describe.each(purposes)('a %s token', (purpose) => {
  test.each(purposes.filter((other) => other !== purpose))(
    'does not work for %s, and is not used up by it',
    async (other) => {
      const { request, use } = await setup();
      const token = await request[purpose]();

      expect(await use[other](token)).toBe(false);

      expect(await use[purpose](token)).toBe(true);
      expect(await use[purpose](token)).toBe(false);
    },
  );
});

test.each(purposes)('a token without a purpose works for %s', async (name) => {
  const { auth, use } = await setup();

  expect(await use[name](await auth.createTemporaryToken(user))).toBe(true);
});

test.each(purposes)('a token for something else fails for %s', async (name) => {
  const { auth, use } = await setup();
  const token = await auth.createTemporaryToken(user, { purpose: 'invite' });

  expect(await use[name](token)).toBe(false);

  await expect(
    auth.verifyTemporaryToken(token, user, { purpose: 'invite' }),
  ).resolves.toBe(user.id);
});

test('verifyTemporaryToken checks the purpose', async () => {
  const { auth } = await setup();
  const token = await auth.createTemporaryToken(user, { purpose: 'invite' });

  expect(auth.decodeTemporaryToken(token).payload.purpose).toBe('invite');

  for (const options of [
    undefined,
    true,
    false,
    {},
    { purpose: undefined },
    { purpose: '' },
    { purpose: 'password-reset' },
  ]) {
    await expect(
      auth.verifyTemporaryToken(token, user, options),
    ).rejects.toThrow('Invalid token purpose');
  }

  const options = { purpose: 'invite', consume: false };

  for (let i = 0; i < 2; i++) {
    await expect(auth.verifyTemporaryToken(token, user, options)).resolves.toBe(
      user.id,
    );
  }

  await auth.verifyTemporaryToken(token, user, { purpose: 'invite' });

  await expect(
    auth.verifyTemporaryToken(token, user, { purpose: 'invite' }),
  ).rejects.toThrow('Invalid token not found');
});

test('the purpose can not be changed or removed', async () => {
  const { auth } = await setup();
  const { payload, signature } = auth.decodeTemporaryToken(
    await auth.createTemporaryToken(user, { purpose: 'invite' }),
  );
  const { purpose: _, ...withoutPurpose } = payload;

  for (const forged of [
    withoutPurpose,
    { ...payload, purpose: 'password-reset' },
  ]) {
    const token = Buffer.from(
      JSON.stringify({ payload: forged, signature }),
    ).toString('base64url');

    await expect(
      auth.verifyTemporaryToken(token, user, { purpose: 'password-reset' }),
    ).rejects.toThrow('Invalid signature');
  }
});
