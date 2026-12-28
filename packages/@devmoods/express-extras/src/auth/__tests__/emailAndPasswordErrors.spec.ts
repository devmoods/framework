import { DoesNotExistError, UniqueViolationError } from '@devmoods/postgres';
import * as bcrypt from 'bcrypt';

import {
  checkIfPasswordsMatch,
  createAuth,
  EmailAndPasswordAuthProvider,
  type EmailAndPasswordOptions,
  hashPassword,
  MemoryTokenStorage,
} from '../../auth.js';
import { errorHandler, Forbidden, NotFound } from '../../errors.js';
import { createLoggerFactory } from '../../logger.js';
import { after, before } from '../../middleware.js';
import { createRouter } from '../../router.js';
import { createTestClient } from '../../vitest/index.js';

interface User {
  id: string;
  email: string;
  password: string | null;
}

const INVALID_LOGIN = {
  type: '/api/problems/unauthorized',
  title: 'Unauthorized',
  detail: 'Invalid email or password',
  status: 401,
};

const INTERNAL_ERROR = {
  type: 'internal-error',
  title: 'Internal Server Error',
  detail: '',
  status: 500,
};

const outage = () =>
  new Error('connect ECONNREFUSED postgres://app:s3cret@db.internal:5432');

class FailingTokenStorage extends MemoryTokenStorage {
  failing = false;

  async set(token: string, userId: string, expiresInSeconds: number) {
    if (this.failing) {
      throw outage();
    }
    return super.set(token, userId, expiresInSeconds);
  }
}

let passwordHash: string;

beforeAll(async () => {
  passwordHash = await hashPassword('12345678');
});

const setup = async ({
  login,
  storedPassword = passwordHash,
  onUserLoggedIn,
}: {
  login?: EmailAndPasswordOptions<User>['login'];
  storedPassword?: string | null;
  onUserLoggedIn?: () => Promise<void>;
} = {}) => {
  const user = { id: '1', email: 'ola@example.com', password: storedPassword };
  const tokenStorage = new FailingTokenStorage();
  const onError = vi.fn();
  const onEmailVerified = vi.fn();
  const onPasswordResetRequest = vi.fn();

  const auth = createAuth<User>({
    getUserById: async () => user,
    filterUser: ({ id }) => ({ id }),
    tokenStorage,
    onUserLoggedIn,
    providers: [
      EmailAndPasswordAuthProvider<User>({
        login:
          login ??
          (async (email, verifyPassword) => {
            if (email !== user.email) {
              throw new DoesNotExistError(`User ${email} not found`);
            }
            await verifyPassword(user.password as string);
            return user;
          }),
        onEmailVerified,
        onPasswordResetRequest,
      }),
    ],
  });

  const logOutput = { captureError: vi.fn(), write: vi.fn() };
  const loggers = createLoggerFactory({ outputs: [logOutput], level: 'info' });

  const app = createRouter();
  app.use((_req, _res, next) => loggers.run(() => next()));
  app.use(before({ auth }));
  app.use('/auth', auth.createRouter());
  app.use(after());
  app.use(errorHandler({ onError }));

  const client = await createTestClient(app);
  const post = (path: string, body: Record<string, string>) =>
    client.post(path, { body: JSON.stringify(body) });

  const logIn = (email = user.email, password = '12345678') =>
    post('/auth/login', { email, password });

  return {
    auth,
    logIn,
    logOutput,
    onEmailVerified,
    onError,
    onPasswordResetRequest,
    post,
    tokenStorage,
    user,
  };
};

describe('a login that is not valid', () => {
  test('answers the same for an unknown email as for a wrong password', async () => {
    const { logIn } = await setup();

    const unknown = await logIn('kari@example.com');
    const wrong = await logIn('ola@example.com', 'wrong-password');

    await expect(unknown).toMatchResponse(401, INVALID_LOGIN);
    await expect(wrong).toMatchResponse(401, INVALID_LOGIN);
    expect(String(unknown.headers.get('set-cookie'))).not.toContain(
      'access_token',
    );
    expect(String(wrong.headers.get('set-cookie'))).not.toContain(
      'access_token',
    );
  });

  test('waits as long for an unknown email as for a wrong password', async () => {
    const { logIn } = await setup();
    vi.stubEnv('NODE_ENV', 'development');

    try {
      for (const email of ['kari@example.com', 'ola@example.com']) {
        const start = performance.now();
        const response = await logIn(email, 'wrong-password');

        expect(response.status).toBe(401);
        // The wait is until 500 ms. A timer can fire a little early.
        expect(performance.now() - start).toBeGreaterThan(480);
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  test.each([
    ['null', async () => null],
    ['a 404', () => Promise.reject(NotFound('No user ola@example.com'))],
    [
      'a 4xx error with expose',
      () =>
        Promise.reject(
          Object.assign(new Error('Locked'), { status: 423, expose: true }),
        ),
    ],
  ])('is 401 when login() gives %s', async (_, login) => {
    const { logIn } = await setup({ login });

    await expect(logIn()).resolves.toMatchResponse(401, INVALID_LOGIN);
  });

  test.each([null, '', '!', 'disabled', '$scrypt$ln=16$abc$def', '$2garbage'])(
    'is 401 when the stored password is %j',
    async (storedPassword) => {
      const { logIn } = await setup({ storedPassword });

      await expect(logIn()).resolves.toMatchResponse(401, INVALID_LOGIN);
    },
  );

  test('is 401 when onUserLoggedIn() throws a 4xx, and leaves no session', async () => {
    const { auth, logIn } = await setup({
      onUserLoggedIn: () => Promise.reject(Forbidden('Blocked')),
    });

    const response = await logIn();

    await expect(response).toMatchResponse(401, INVALID_LOGIN);
    expect(response.headers.get('set-cookie')).not.toContain('access_token');
    await expect(auth.listSessions('1')).resolves.toEqual([]);
  });

  test('is a warning in the log, and not an error', async () => {
    const { logIn, logOutput } = await setup();

    await logIn('ola@example.com', 'wrong-password');

    expect(logOutput.captureError).not.toHaveBeenCalled();
    expect(logOutput.write).toHaveBeenCalledWith(
      expect.objectContaining({
        level: 'warn',
        message: 'login failed: Passwords do not match',
      }),
    );
  });
});

describe('a login when something is broken', () => {
  test('a failed lookup goes to the error handler, with no details in the answer', async () => {
    const error = outage();
    const { logIn, onError } = await setup({
      login: () => Promise.reject(error),
    });

    const response = await logIn();

    await expect(response).toMatchResponse(500, INTERNAL_ERROR);
    expect(onError.mock.calls).toEqual([[error]]);
  });

  test('a failed token storage goes to the error handler, and the next login works', async () => {
    const { auth, logIn, onError, tokenStorage } = await setup();
    tokenStorage.failing = true;

    const failed = await logIn();

    await expect(failed).toMatchResponse(500, INTERNAL_ERROR);
    expect(failed.headers.get('set-cookie')).not.toContain('access_token');
    expect(onError.mock.calls).toEqual([[outage()]]);
    await expect(auth.listSessions('1')).resolves.toEqual([]);

    tokenStorage.failing = false;

    await expect(logIn()).resolves.toMatchResponse(201, {
      token: expect.any(String),
    });
    await expect(auth.listSessions('1')).resolves.toHaveLength(1);
  });

  test('a wrong password is 401 also when the token storage fails', async () => {
    const { logIn, tokenStorage } = await setup();
    tokenStorage.failing = true;

    await expect(
      logIn('ola@example.com', 'wrong-password'),
    ).resolves.toMatchResponse(401, INVALID_LOGIN);
  });

  test('a failed onUserLoggedIn() goes to the error handler, and leaves no session', async () => {
    const { auth, logIn } = await setup({
      onUserLoggedIn: () => Promise.reject(outage()),
    });

    const response = await logIn();

    await expect(response).toMatchResponse(500, INTERNAL_ERROR);
    expect(response.headers.get('set-cookie')).not.toContain('access_token');
    await expect(auth.listSessions('1')).resolves.toEqual([]);
  });

  test('a broken constraint is not a wrong password, and shows no values', async () => {
    const detail = 'Key (email)=(kari@example.com) already exists.';
    const { logIn } = await setup({
      login: () =>
        Promise.reject(
          new UniqueViolationError(`duplicate key: ${detail}`, { detail }),
        ),
    });

    await expect(logIn()).resolves.toMatchResponse(
      409,
      expect.objectContaining({ detail: 'duplicate key' }),
    );
  });
});

test('an email with a NUL character is unknown, and is not looked up', async () => {
  const login = vi.fn();
  const { logIn } = await setup({ login });

  await expect(logIn('ola\0@example.com')).resolves.toMatchResponse(
    401,
    INVALID_LOGIN,
  );
  expect(login).not.toHaveBeenCalled();
});

test('login() that gives null verifies no email and sends no reset', async () => {
  const { auth, onEmailVerified, onPasswordResetRequest, post, user } =
    await setup({ login: async () => null });
  const token = await auth.createTemporaryToken(user, {
    purpose: 'verify-email',
  });

  await expect(
    post('/auth/verify-email', { token, email: 'kari@example.com' }),
  ).resolves.toMatchResponse(401);
  await expect(
    post('/auth/reset', { email: 'kari@example.com' }),
  ).resolves.toMatchResponse(202);

  expect(onEmailVerified).not.toHaveBeenCalled();
  expect(onPasswordResetRequest).not.toHaveBeenCalled();
});

test('a login with a bcrypt hash works, and gives a new argon2 hash', async () => {
  const storedPassword = await bcrypt.hash('12345678', 4);
  const { logIn } = await setup({ storedPassword });

  await expect(logIn()).resolves.toMatchResponse(201);
  await expect(
    logIn('ola@example.com', 'wrong-password'),
  ).resolves.toMatchResponse(401, INVALID_LOGIN);
  await expect(
    checkIfPasswordsMatch(storedPassword, '12345678'),
  ).resolves.toMatch(/^\$argon2id\$/);
});
