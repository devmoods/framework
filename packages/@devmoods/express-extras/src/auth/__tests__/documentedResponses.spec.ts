import { overrideConfig } from '@devmoods/config';
import { Ajv } from 'ajv';

import {
  ChangeEmailAuthProvider,
  createAuth,
  EmailAndPasswordAuthProvider,
  GoogleAuthProvider,
  hashPassword,
  MemoryTokenStorage,
  PasskeyAuthProvider,
  PasswordlessAuthProvider,
  type StoredPasskey,
} from '../../auth.js';
import { errorHandler } from '../../errors.js';
import { impress } from '../../listen.js';
import { after, before } from '../../middleware.js';
import { toOpenAPISpec } from '../../routes.js';
import { createTestClient, createTestPasskeys } from '../../vitest/index.js';
import * as googleClient from '../google-client.js';

interface User {
  id: string;
  email: string;
}

const PUBLIC_URL = 'http://localhost:3000';
const PASSWORD = 'correct horse';

let resetConfig: () => void;

beforeEach(() => {
  resetConfig = overrideConfig({ PUBLIC_URL, AUTH_JWT_SECRET: 'test-secret' });
});

afterEach(() => {
  vi.restoreAllMocks();
  resetConfig();
});

/** So a field that the schema does not have is an error. */
function forbidOtherFields(schema: unknown): unknown {
  if (Array.isArray(schema)) {
    return schema.map(forbidOtherFields);
  }
  if (typeof schema !== 'object' || schema === null) {
    return schema;
  }
  return {
    ...Object.fromEntries(
      Object.entries(schema).map(([key, value]) => [
        key,
        forbidOtherFields(value),
      ]),
    ),
    ...('properties' in schema &&
      'type' in schema && { additionalProperties: false }),
  };
}

async function setUp() {
  const ola: User = { id: '1', email: 'ola@example.com' };
  const password = await hashPassword(PASSWORD);
  const passkeys = new Map<string, StoredPasskey>();
  /** What the user got by email, the last of each. */
  const inbox = {
    resetToken: '',
    verifyToken: '',
    challengeId: '',
    otp: '',
    currentEmailOtp: '',
    newEmailOtp: '',
  };

  const auth = createAuth<User>({
    getUserById: async () => ola,
    filterUser: ({ id, email }) => ({ id, email }),
    tokenStorage: new MemoryTokenStorage(),
    providers: [
      EmailAndPasswordAuthProvider<User>({
        async login(_email, verifyPassword) {
          await verifyPassword(password);
          return ola;
        },
        async onPasswordResetRequest(_user, token) {
          inbox.resetToken = token;
        },
        async onEmailVerificationRequest(_user, token) {
          inbox.verifyToken = token;
        },
      }),
      PasswordlessAuthProvider<User>({
        getUserByEmail: async (email) => (email === ola.email ? ola : null),
        async onLoginRequest(_user, challengeId, _token, otp) {
          Object.assign(inbox, { challengeId, otp });
        },
      }),
      ChangeEmailAuthProvider<User>({
        async onEmailChangeRequest(_user, { currentEmailOtp, newEmailOtp }) {
          Object.assign(inbox, { currentEmailOtp, newEmailOtp });
        },
        onEmailChanged: async () => {},
      }),
      PasskeyAuthProvider<User>({
        rpName: 'Test',
        getAccountName: (user) => user.email,
        getPasskeys: async () => [...passkeys.values()],
        getPasskey: async (id) => passkeys.get(id) ?? null,
        async savePasskey(user, passkey) {
          passkeys.set(passkey.id, { ...passkey, userId: user.id });
        },
        onPasskeyUsed: async () => {},
      }),
      GoogleAuthProvider<User>({
        clientId: 'test',
        clientSecret: 'test',
        redirectUri: '/',
        getOrCreateUserFromUserIdentifier: async () => ola,
      }),
    ],
  });

  const app = impress();
  app.use(before({ auth, csrf: false }));
  app.use('/api/auth', auth.createRouter());
  app.use(after());
  app.use(errorHandler());

  const { paths } = toOpenAPISpec(app);
  const untested = new Set(
    Object.entries(paths).flatMap(([path, operations]) =>
      Object.keys(operations).map((method) => `${method} ${path}`),
    ),
  );

  const client = await createTestClient(app, {
    headers: { accept: 'application/json' },
    retryOn: () => () => false,
  });

  /** Calls a route, and checks that the answer is the one in the spec. */
  const call = async (
    method: 'get' | 'post',
    path: string,
    {
      body,
      url = path,
      isLoggedIn = false,
    }: { body?: unknown; url?: string; isLoggedIn?: boolean } = {},
  ) => {
    // A new session each time: some of the routes end all sessions
    const session = isLoggedIn ? await auth.createSession(ola) : undefined;
    const response = await client[method]<any>(`/api/auth${url}`, {
      ...(body !== undefined && { body: JSON.stringify(body) }),
      ...(session && { headers: { Authorization: `Bearer ${session.token}` } }),
    });

    const [[status, documented]] = Object.entries<any>(
      paths[`/api/auth${path}`][method].responses,
    ).filter(([code]) => /^[23]/.test(code));
    const schema = documented.content?.['application/json'].schema;
    const name = `${method} ${path}`;

    expect(`${name} ${response.status}`).toEqual(`${name} ${status}`);

    if (schema) {
      const ajv = new Ajv({ strict: false });
      ajv.validate(forbidOtherFields(schema) as object, response.jsonData);

      expect({ name, errors: ajv.errors }).toEqual({ name, errors: null });
    } else {
      // No schema is only right when there is no JSON
      expect(response.headers.get('content-type') ?? '').not.toContain('json');
    }

    untested.delete(`${method} /api/auth${path}`);
    return response;
  };

  return { call, inbox, untested, email: ola.email };
}

test('each auth route answers what the OpenAPI spec says', async () => {
  const { call, inbox, untested, email } = await setUp();

  const loggedOut = await call('post', '/token/refresh');

  expect(loggedOut.jsonData).toEqual({ token: null, user: null });

  const loggedIn = await call('post', '/token/refresh', { isLoggedIn: true });

  expect(loggedIn.jsonData.user).toEqual({ id: '1', email });

  await call('get', '/me', { isLoggedIn: true });
  await call('post', '/logout', { isLoggedIn: true });

  await call('post', '/login', { body: { email, password: PASSWORD } });
  await call('post', '/reset', { body: { email } });
  await call('get', '/reset/{token}', { url: `/reset/${inbox.resetToken}` });
  await call('post', '/change-password', {
    body: { token: inbox.resetToken, password: PASSWORD },
  });
  await call('post', '/verify-email-request', { body: { email } });
  await call('post', '/verify-email', {
    body: { token: inbox.verifyToken, email },
  });

  await call('post', '/passwordless/request-token', {
    body: { email: 'unknown@example.com' },
  });
  await call('post', '/passwordless/request-token', { body: { email } });
  await call('post', '/passwordless/login', {
    body: { type: 'otp', challengeId: inbox.challengeId, otp: inbox.otp },
  });

  const change = await call('post', '/change-email-request', {
    body: { email: 'new@example.com' },
    isLoggedIn: true,
  });
  await call('post', '/change-email', {
    body: {
      challengeId: change.jsonData.challengeId,
      currentEmailOtp: inbox.currentEmailOtp,
      newEmailOtp: inbox.newEmailOtp,
    },
    isLoggedIn: true,
  });

  const device = createTestPasskeys({ origin: PUBLIC_URL });
  const registerOptions = await call('post', '/passkey/register-options', {
    isLoggedIn: true,
  });
  await call('post', '/passkey/register', {
    body: device.create(registerOptions.jsonData),
    isLoggedIn: true,
  });
  // Now with the passkey in `excludeCredentials`
  const nextOptions = await call('post', '/passkey/register-options', {
    isLoggedIn: true,
  });

  expect(nextOptions.jsonData.excludeCredentials).toHaveLength(1);

  const loginOptions = await call('post', '/passkey/login-options');
  await call('post', '/passkey/login', {
    body: device.get(loginOptions.jsonData),
  });

  vi.spyOn(googleClient, 'exchangeGoogleAuthorizationCode').mockResolvedValue({
    id_token: 'token',
  } as never);
  vi.spyOn(googleClient, 'verifyGoogleIdToken').mockResolvedValue({
    sub: 'google-1',
    email,
    email_verified: true,
  } as never);
  const googleLogin = await call('get', '/google/login');
  const query = new URLSearchParams({
    code: '123',
    scope: 'openid email profile',
    state: new URL(googleLogin.headers.get('location')!).searchParams.get(
      'state',
    )!,
  });
  await call('get', '/google/callback', { url: `/google/callback?${query}` });

  // A new route must be called here too
  expect([...untested]).toEqual([]);
});
