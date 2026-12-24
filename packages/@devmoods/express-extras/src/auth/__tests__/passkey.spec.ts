import { randomUUID } from 'node:crypto';

import { overrideConfig } from '@devmoods/config';
import { DoesNotExistError } from '@devmoods/postgres';

import type * as ImportOptional from '../../importOptional.js';

import {
  createAuth,
  MemoryTokenStorage,
  type Passkey,
  PasskeyAuthProvider,
  type PasskeyAuthProviderOptions,
  RedisTokenStorage,
  type StoredPasskey,
} from '../../auth.js';
import { errorHandler } from '../../errors.js';
import { impress } from '../../listen.js';
import { after, before } from '../../middleware.js';
import { createRedis } from '../../redis.js';
import {
  createTestClient,
  createTestPasskeys,
  type TestPasskeysOptions,
} from '../../vitest/index.js';

interface User {
  id: string;
  email: string;
}

type SavedPasskey = Passkey & { userId: string };

const ola: User = { id: '1', email: 'ola@example.com' };
const kari: User = { id: '2', email: 'kari@example.com' };

const PUBLIC_URL = 'http://localhost:3000';

const body = (value: unknown) => ({ body: JSON.stringify(value) });

function setUp({
  tokenStorage = new MemoryTokenStorage(),
  ...overrides
}: Partial<PasskeyAuthProviderOptions<User>> & {
  tokenStorage?: MemoryTokenStorage | RedisTokenStorage;
} = {}) {
  const saved = new Map<string, SavedPasskey>();
  const getUserById = vi.fn(async (id: string) =>
    [ola, kari].find((user) => user.id === id)!,
  );
  const hooks = {
    getPasskeys: vi.fn(async (user: User) =>
      [...saved.values()].filter(({ userId }) => userId === user.id),
    ),
    getPasskey: vi.fn(
      async (id: string): Promise<StoredPasskey | null> =>
        saved.get(id) ?? null,
    ),
    savePasskey: vi.fn(async (user: User, passkey: Passkey) => {
      saved.set(passkey.id, { ...passkey, userId: user.id });
    }),
    onPasskeyUsed: vi.fn(async ({ id }: StoredPasskey, counter: number) => {
      saved.get(id)!.counter = counter;
    }),
  };

  const auth = createAuth<User>({
    getUserById,
    filterUser: ({ id }) => ({ id }),
    tokenStorage,
    providers: [
      PasskeyAuthProvider<User>({
        rpName: 'Test',
        getAccountName: (user) => user.email,
        ...hooks,
        ...overrides,
      }),
    ],
  });

  const app = impress();
  app.use(before({ auth }));
  app.use('/auth', auth.createRouter());
  app.use(after());
  app.use(errorHandler());

  /** A browser with a device, logged in as `user`. */
  const open = async (
    user?: User,
    options: Partial<TestPasskeysOptions> = {},
  ) => {
    const headers: Record<string, string> = {};
    if (user) {
      const { token } = await auth.createSession(user);
      headers['Authorization'] = `Bearer ${token}`;
    }
    const client = await createTestClient(app, {
      headers,
      retryOn: () => () => false,
    });
    const device = createTestPasskeys({ origin: PUBLIC_URL, ...options });

    const getOptions = async (path: 'register-options' | 'login-options') =>
      (await client.post<any>(`/auth/passkey/${path}`)).jsonData;

    const register = (credential: unknown) =>
      client.post<any>('/auth/passkey/register', body(credential));

    const login = (credential: unknown) =>
      client.post<any>('/auth/passkey/login', body(credential));

    return {
      client,
      device,
      getOptions,
      register,
      login,
      addPasskey: async () =>
        register(device.create(await getOptions('register-options'))),
      logIn: async () => login(device.get(await getOptions('login-options'))),
    };
  };

  return { app, auth, hooks, saved, getUserById, open };
}

const problem = (detail: string) => expect.objectContaining({ detail });

describe.each(['memory', 'redis'])('with %s storage', (kind) => {
  let close = async () => {};
  let tokenStorage: MemoryTokenStorage | RedisTokenStorage;

  beforeEach(async () => {
    if (kind === 'redis') {
      const redis = createRedis();
      await redis.connect();
      close = async () => void (await redis.close());
      tokenStorage = new RedisTokenStorage(redis, randomUUID());
    } else {
      tokenStorage = new MemoryTokenStorage();
    }
  });

  afterEach(() => close());

  test('a user adds a passkey and logs in with it', async () => {
    const { open, saved, app } = setUp({ tokenStorage });
    const browser = await open(ola);

    const added = await browser.addPasskey();

    const [passkey] = saved.values();

    await expect(added).toMatchResponse(201, { id: passkey.id });
    expect(passkey).toEqual({
      id: expect.stringMatching(/^[\w-]{22}$/),
      userId: ola.id,
      publicKey: expect.stringMatching(/^[\w-]+$/),
      counter: 0,
      transports: ['internal'],
    });

    const response = await browser.logIn();

    await expect(response).toMatchResponse(201, { token: expect.any(String) });
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('set-cookie')).toContain('access_token=');

    const other = await createTestClient(app, {
      headers: { Authorization: `Bearer ${response.jsonData.token}` },
    });

    await expect(await other.get('/auth/me')).toMatchResponse(200, {
      id: ola.id,
    });
  });

  test('a login works once, also when it is sent twice at the same time', async () => {
    const { open } = setUp({ tokenStorage });
    const browser = await open(ola);
    await browser.addPasskey();
    const credential = browser.device.get(
      await browser.getOptions('login-options'),
    );

    const responses = await Promise.all([
      browser.login(credential),
      browser.login(credential),
    ]);

    expect(
      responses.map(({ status }) => status).toSorted((a, b) => a - b),
    ).toEqual([201, 401]);
    await expect(await browser.login(credential)).toMatchResponse(
      401,
      problem('Passkey challenge is used or too old'),
    );
  });
});

describe('options', () => {
  test('are for the host of PUBLIC_URL, and ask who the user is', async () => {
    const { open } = setUp();
    const browser = await open(ola);

    expect(await browser.getOptions('register-options')).toMatchObject({
      rp: { id: 'localhost', name: 'Test' },
      user: { name: ola.email, displayName: ola.email },
      timeout: 300_000,
      excludeCredentials: [],
      attestation: 'none',
      authenticatorSelection: {
        residentKey: 'required',
        userVerification: 'required',
      },
    });

    const login = await browser.getOptions('login-options');

    expect(login).toMatchObject({
      rpId: 'localhost',
      timeout: 300_000,
      userVerification: 'required',
    });
    expect(login.allowCredentials).toBeUndefined();
  });

  test('have the same user id each time, and other users have another', async () => {
    const { open } = setUp();
    const getUserHandle = async (user: User) =>
      (await (await open(user)).getOptions('register-options')).user.id;

    const handle = await getUserHandle(ola);

    expect(await getUserHandle(ola)).toBe(handle);
    expect(await getUserHandle(kari)).not.toBe(handle);
  });

  test('leave out the passkeys the user has, with or without transports', async () => {
    const { open } = setUp({
      getPasskeys: async () => [
        { id: 'YQ', transports: ['usb'] },
        { id: 'Yg', transports: null },
        { id: 'Yw' },
      ],
    });
    const browser = await open(ola);

    const { excludeCredentials } = await browser.getOptions('register-options');

    expect(excludeCredentials).toEqual([
      { id: 'YQ', type: 'public-key', transports: ['usb'] },
      { id: 'Yg', type: 'public-key', transports: [] },
      { id: 'Yw', type: 'public-key', transports: [] },
    ]);
  });

  test('a parent domain and more origins', async () => {
    const { open } = setUp({
      rpId: 'example.com',
      origins: ['https://example.com', 'https://app.example.com'],
    });
    const browser = await open(ola, { origin: 'https://app.example.com' });

    await expect(await browser.addPasskey()).toMatchResponse(201);
    await expect(await browser.logIn()).toMatchResponse(201);

    browser.device.options.origin = 'https://evil.example.com';

    await expect(await browser.logIn()).toMatchResponse(
      401,
      problem('Invalid passkey'),
    );
  });
});

test('PUBLIC_URL is only needed when a passkey is used', async () => {
  onTestFinished(overrideConfig({ PUBLIC_URL: '' }));
  const { open } = setUp();
  const browser = await open();

  await expect(
    await browser.client.post('/auth/passkey/login-options'),
  ).toMatchResponse(500);

  // Without `origins`, no answer can be checked
  const { open: openHalf } = setUp({ rpId: 'localhost' });

  await expect(await (await openHalf(ola)).addPasskey()).toMatchResponse(500);

  const { open: openOther } = setUp({
    rpId: 'example.com',
    origins: ['https://example.com'],
  });
  const other = await openOther(ola, { origin: 'https://example.com' });

  await expect(await other.addPasskey()).toMatchResponse(201);
  await expect(await other.logIn()).toMatchResponse(201);
});

describe('adding a passkey', () => {
  test('needs a login', async () => {
    const { open, hooks } = setUp();
    const browser = await open(ola);
    const credential = browser.device.create(
      await browser.getOptions('register-options'),
    );
    const nobody = await open();

    await expect(
      await nobody.client.post('/auth/passkey/register-options'),
    ).toMatchResponse(401);
    await expect(await nobody.register(credential)).toMatchResponse(401);
    expect(hooks.savePasskey).not.toHaveBeenCalled();
  });

  test('works once, and only for the user who asked', async () => {
    const { open, saved } = setUp();
    const browser = await open(ola);
    const other = await open(kari);
    const credential = browser.device.create(
      await browser.getOptions('register-options'),
    );
    const tooOld = problem('Passkey challenge is used or too old');

    await expect(await other.register(credential)).toMatchResponse(401, tooOld);
    await expect(await browser.register(credential)).toMatchResponse(201);

    saved.clear();

    await expect(await browser.register(credential)).toMatchResponse(
      401,
      tooOld,
    );
    expect(saved.size).toBe(0);
  });

  test('does not take a passkey from another user', async () => {
    const { open, saved } = setUp();
    const browser = await open(ola);
    await browser.addPasskey();
    const other = await open(kari);
    const creation = await other.getOptions('register-options');
    const [passkey] = saved.values();
    const credential = other.device.create(creation);
    // The id is in the signed data too, so swap it there
    const attestation = Buffer.from(
      credential.response.attestationObject,
      'base64url',
    );
    Buffer.from(passkey.id, 'base64url').copy(
      attestation,
      attestation.indexOf(Buffer.from(credential.id, 'base64url')),
    );

    const response = await other.register({
      ...credential,
      id: passkey.id,
      rawId: passkey.id,
      response: {
        ...credential.response,
        attestationObject: attestation.toString('base64url'),
      },
    });

    await expect(response).toMatchResponse(
      409,
      problem('The passkey is added already'),
    );
    expect(saved.get(passkey.id)!.userId).toBe(ola.id);
  });

  test('says no to another site, and to a device that did not check the user', async () => {
    const { open, hooks } = setUp();
    const phished = await open(ola, { origin: 'http://localhost:4000' });
    const unlocked = await open(ola, { userVerified: false });

    await expect(await phished.addPasskey()).toMatchResponse(
      401,
      problem('Invalid passkey'),
    );
    await expect(await unlocked.addPasskey()).toMatchResponse(
      401,
      problem('Invalid passkey'),
    );
    expect(hooks.savePasskey).not.toHaveBeenCalled();
  });

  test('works for a browser that does not tell the transports', async () => {
    const { open, saved } = setUp();
    const browser = await open(ola);
    const { response, ...credential } = browser.device.create(
      await browser.getOptions('register-options'),
    );

    const added = await browser.register({
      ...credential,
      response: { ...response, transports: undefined },
    });

    await expect(added).toMatchResponse(201);
    expect(saved.get(credential.id)!.transports).toEqual([]);
  });

  test('fails when the app can not save it', async () => {
    const { open } = setUp({
      savePasskey: async () => {
        throw new Error('no database');
      },
    });
    const browser = await open(ola);

    await expect(await browser.addPasskey()).toMatchResponse(500);
  });
});

describe('login', () => {
  test('does not take the challenge of a new passkey', async () => {
    const { open } = setUp();
    const browser = await open(ola);
    await browser.addPasskey();
    const { challenge } = await browser.getOptions('register-options');

    const response = await browser.login(
      browser.device.get({ challenge, rpId: 'localhost' }),
    );

    await expect(response).toMatchResponse(
      401,
      problem('Passkey challenge is used or too old'),
    );
  });

  test('does not take a challenge after 5 minutes', async () => {
    const { open } = setUp();
    const browser = await open(ola);
    await browser.addPasskey();
    const credential = browser.device.get(
      await browser.getOptions('login-options'),
    );
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now + 5 * 60 * 1000);

    await expect(await browser.login(credential)).toMatchResponse(401);
  });

  test('says no to a wrong signature, another site and a device that did not check the user', async () => {
    const { open, hooks } = setUp();
    const browser = await open(ola);
    await browser.addPasskey();
    const { response, ...credential } = browser.device.get(
      await browser.getOptions('login-options'),
    );
    const other = browser.device.get(await browser.getOptions('login-options'));

    await expect(
      await browser.login({
        ...credential,
        response: { ...response, signature: other.response.signature },
      }),
    ).toMatchResponse(401, problem('Invalid passkey'));

    browser.device.options.origin = 'http://localhost:4000';

    await expect(await browser.logIn()).toMatchResponse(
      401,
      problem('Invalid passkey'),
    );

    browser.device.options.origin = PUBLIC_URL;
    browser.device.options.userVerified = false;

    await expect(await browser.logIn()).toMatchResponse(
      401,
      problem('Invalid passkey'),
    );
    expect(hooks.onPasskeyUsed).not.toHaveBeenCalled();
  });

  test('says no to a passkey that says it is for another user', async () => {
    const { open, saved } = setUp();
    const browser = await open(ola);
    await browser.addPasskey();
    const [passkey] = saved.values();
    passkey.userId = kari.id;

    await expect(await browser.logIn()).toMatchResponse(
      401,
      problem('Invalid passkey'),
    );
  });

  test('saves the counter, and says no when it does not go up', async () => {
    const { open, hooks, saved } = setUp();
    const browser = await open(ola, { counter: 1 });
    await browser.addPasskey();
    const [passkey] = saved.values();

    expect(passkey.counter).toBe(1);

    browser.device.options.counter = 5;

    await expect(await browser.logIn()).toMatchResponse(201);
    expect(hooks.onPasskeyUsed).toHaveBeenCalledWith(
      expect.objectContaining({ id: passkey.id, userId: ola.id }),
      5,
    );
    expect(passkey.counter).toBe(5);
    // A copy of the key, that was used fewer times
    await expect(await browser.logIn()).toMatchResponse(
      401,
      problem('Invalid passkey'),
    );
  });

  test('takes a counter that is a string, like a bigint from Postgres', async () => {
    const { open, hooks, saved } = setUp();
    const browser = await open(ola, { counter: 1 });
    await browser.addPasskey();
    const [passkey] = saved.values();
    hooks.getPasskey.mockResolvedValue({ ...passkey, counter: '9' });
    browser.device.options.counter = 10;

    await expect(await browser.logIn()).toMatchResponse(201);

    browser.device.options.counter = 8;

    await expect(await browser.logIn()).toMatchResponse(401);
  });

  test.each([undefined, 'many', -1])(
    'fails when the saved counter is %s',
    async (counter) => {
      const { open, hooks, saved } = setUp();
      const browser = await open(ola);
      await browser.addPasskey();
      const [passkey] = saved.values();
      hooks.getPasskey.mockResolvedValue({
        ...passkey,
        counter: counter as number,
      });

      await expect(await browser.logIn()).toMatchResponse(500);
    },
  );

  test('a passkey that is deleted', async () => {
    const { open, hooks, saved } = setUp();
    const browser = await open(ola);
    await browser.addPasskey();
    saved.clear();
    const notFound = problem('Passkey not found');

    await expect(await browser.logIn()).toMatchResponse(401, notFound);

    hooks.getPasskey.mockRejectedValue(new DoesNotExistError('gone'));

    await expect(await browser.logIn()).toMatchResponse(401, notFound);

    // Not the same as no passkey
    hooks.getPasskey.mockRejectedValue(new Error('no database'));

    await expect(await browser.logIn()).toMatchResponse(500);
  });

  test('a user who is deleted', async () => {
    const { open, getUserById } = setUp();
    const browser = await open(ola);
    await browser.addPasskey();
    // Else the session of the browser asks for the user too
    const { login, getOptions } = await open();
    const logIn = async () =>
      login(browser.device.get(await getOptions('login-options')));
    const notFound = problem('User not found');

    getUserById.mockRejectedValue(new DoesNotExistError('gone'));

    await expect(await logIn()).toMatchResponse(401, notFound);

    getUserById.mockResolvedValue(undefined as never);

    await expect(await logIn()).toMatchResponse(401, notFound);

    getUserById.mockRejectedValue(new Error('no database'));

    await expect(await logIn()).toMatchResponse(500);
  });

  test('makes no session when the app can not save the use', async () => {
    const { open, hooks } = setUp();
    const browser = await open(ola);
    await browser.addPasskey();
    hooks.onPasskeyUsed.mockRejectedValue(new Error('no database'));

    const response = await browser.logIn();

    await expect(response).toMatchResponse(500);
    expect(response.headers.get('set-cookie')).toBeNull();
  });

  test.each([
    ['not JSON', 'nope', 'clientDataJSON is not valid'],
    ['null', 'null', 'clientDataJSON is not valid'],
    ['no challenge', '{}', 'clientDataJSON has no challenge'],
  ])('clientDataJSON that is wrong: %s', async (_name, text, reason) => {
    const { open } = setUp();
    const browser = await open(ola);
    await browser.addPasskey();
    const { response, ...credential } = browser.device.get(
      await browser.getOptions('login-options'),
    );

    await expect(
      await browser.login({
        ...credential,
        response: {
          ...response,
          clientDataJSON: Buffer.from(text).toString('base64url'),
        },
      }),
    ).toMatchResponse(400, expect.objectContaining({ reason }));
  });

  test('a body that is not a passkey', async () => {
    const { open } = setUp();
    const browser = await open();

    await expect(await browser.login({})).toMatchResponse(400);
    await expect(await browser.register({})).toMatchResponse(400);
  });
});

test('says to install @simplewebauthn/server', async () => {
  vi.resetModules();
  vi.doMock('../../importOptional.js', async (importOriginal) => {
    const { importOptional } = await importOriginal<typeof ImportOptional>();
    return {
      importOptional: (
        name: string,
        _load: unknown,
        usedFor: string,
        options?: { dev?: boolean },
      ) =>
        importOptional(
          name,
          async () => {
            throw Object.assign(
              new Error(`Cannot find package '${name}' imported from /app`),
              { code: 'ERR_MODULE_NOT_FOUND' },
            );
          },
          usedFor,
          options,
        ),
    };
  });
  onTestFinished(() => {
    vi.doUnmock('../../importOptional.js');
    vi.resetModules();
  });
  const { PasskeyAuthProvider: Provider } = await import('../../auth.js');
  const post = vi.fn();
  Provider({ rpName: 'Test' } as never).setupRoutes(
    { post } as never,
    { middleware: () => {} } as never,
  );
  const loginOptions = post.mock.calls.find(
    ([path]) => path === '/passkey/login-options',
  )!;

  await expect(loginOptions.at(-1)()).rejects.toThrow(
    'PasskeyAuthProvider needs the package "@simplewebauthn/server", but it is not installed. Add it to your app: pnpm add @simplewebauthn/server',
  );
});

test('a test device without a passkey for the domain', () => {
  const device = createTestPasskeys({ origin: PUBLIC_URL });

  expect(() => device.get({ challenge: 'x', rpId: 'localhost' })).toThrow(
    'No passkey for localhost. Call create() first',
  );
});
