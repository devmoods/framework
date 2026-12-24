import { randomUUID } from 'node:crypto';

import {
  ChangeEmailAuthProvider,
  MemoryTokenStorage,
  PasswordlessAuthProvider,
  RedisTokenStorage,
  createAuth,
  type EmailChangeRequest,
  type TokenStorage,
} from '../../auth.js';
import { Conflict, errorHandler } from '../../errors.js';
import { impress } from '../../listen.js';
import { after, before } from '../../middleware.js';
import { createRedis } from '../../redis.js';
import { createTestClient } from '../../vitest/index.js';

interface User {
  id: string;
  email: string;
}

const newEmail = 'new@example.com';

/** Another code than `otp` */
const wrong = (otp: string) => (otp === '999999' ? '100000' : '999999');

async function setup(tokenStorage: TokenStorage = new MemoryTokenStorage()) {
  const users: User[] = [
    { id: '1', email: 'old@example.com' },
    { id: '2', email: 'other@example.com' },
  ];
  const onEmailChangeRequest =
    vi.fn<(user: User, request: EmailChangeRequest) => Promise<void>>();
  const onEmailChanged = vi.fn(async (user: User, email: string) => {
    users[users.findIndex(({ id }) => id === user.id)] = { ...user, email };
  });
  const onLoginRequest = vi.fn();

  const auth = createAuth<User>({
    getUserById: async (id) => users.find((user) => user.id === id)!,
    filterUser: (user) => user,
    tokenStorage,
    providers: [
      ChangeEmailAuthProvider({ onEmailChangeRequest, onEmailChanged }),
      PasswordlessAuthProvider({
        getUserByEmail: async (email) =>
          users.find((user) => user.email === email) ?? null,
        onLoginRequest,
      }),
    ],
  });

  const app = impress();
  app.use(before({ csrf: false, auth }));
  app.use('/auth', auth.createRouter());
  app.use(after());
  app.use(errorHandler());

  /** A browser, with or without somebody logged in */
  const open = async (user?: User) => {
    const client = await createTestClient(app);
    const post = <T>(path: string, body: object) =>
      client.post<T>(`/auth${path}`, { body: JSON.stringify(body) });

    if (user) {
      const { challengeId, otp } = await auth.createOtp(user);
      await post('/passwordless/login', { type: 'otp', challengeId, otp });
    }

    /** Ask for a change, and get the codes from the emails */
    const requestChange = async (email = newEmail) => {
      const response = await post<{ challengeId: string }>(
        '/change-email-request',
        { email },
      );

      expect(response.status).toBe(202);

      const { currentEmailOtp, newEmailOtp } =
        onEmailChangeRequest.mock.lastCall![1];
      const { challengeId } = response.jsonData!;
      return { challengeId, currentEmailOtp, newEmailOtp };
    };

    return { post, requestChange, me: () => client.get('/auth/me') };
  };

  return {
    auth,
    users,
    open,
    onEmailChangeRequest,
    onEmailChanged,
    onLoginRequest,
  };
}

describe.each(['redis', 'memory'])('change email (%s storage)', (kind) => {
  let close = async () => {};
  let tokenStorage: TokenStorage;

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

  test('saves the new address when both codes are right', async () => {
    const { users, open, onEmailChangeRequest, onEmailChanged } =
      await setup(tokenStorage);
    const [user] = users;
    const browser = await open(user);

    const codes = await browser.requestChange();

    expect(onEmailChangeRequest).toHaveBeenCalledExactlyOnceWith(user, {
      newEmail,
      currentEmailOtp: expect.stringMatching(/^\d{6}$/),
      newEmailOtp: expect.stringMatching(/^\d{6}$/),
    });
    expect(onEmailChanged).not.toHaveBeenCalled();

    await expect(await browser.post('/change-email', codes)).toMatchResponse(
      201,
      { token: expect.any(String) },
    );

    expect(onEmailChanged).toHaveBeenCalledExactlyOnceWith(user, newEmail);

    // The browser that did it is still logged in
    await expect(await browser.me()).toMatchResponse(200, {
      id: user.id,
      email: newEmail,
    });

    // The codes work once
    await expect(await browser.post('/change-email', codes)).toMatchResponse(
      400,
    );
    expect(onEmailChanged).toHaveBeenCalledOnce();
  });

  test('ends the other sessions, links and codes of the user', async () => {
    const { auth, users, open, onLoginRequest } = await setup(tokenStorage);
    const [user, otherUser] = users;
    const browser = await open(user);
    const phone = await open(user);
    const otherBrowser = await open(otherUser);
    const oldInbox = await open();

    // Sent to the old address before the change, but not used
    await oldInbox.post('/passwordless/request-token', { email: user.email });
    const [, challengeId, token, otp] = onLoginRequest.mock.lastCall!;
    const otherToken = await auth.createTemporaryToken(otherUser);
    const otherOtp = await auth.createOtp(otherUser);
    const secondRequest = await browser.requestChange('second@example.com');

    await expect(
      await browser.post('/change-email', await browser.requestChange()),
    ).toMatchResponse(201);

    await expect(await phone.me()).toMatchResponse(401);
    await expect(
      await oldInbox.post('/passwordless/login', { type: 'token', token }),
    ).toMatchResponse(401);
    await expect(
      await oldInbox.post('/passwordless/login', {
        type: 'otp',
        challengeId,
        otp,
      }),
    ).toMatchResponse(401);
    await expect(
      await browser.post('/change-email', secondRequest),
    ).toMatchResponse(400);

    // Nothing happens to other users
    await expect(await otherBrowser.me()).toMatchResponse(200);
    await expect(
      auth.verifyTemporaryToken(otherToken, otherUser),
    ).resolves.toBe(otherUser.id);
    await expect(
      auth.verifyOtp(otherOtp.challengeId, otherOtp.otp, otherUser),
    ).resolves.toBe(otherUser.id);

    // New links and codes work
    const changedUser = users[0];

    await expect(
      auth.verifyTemporaryToken(
        await auth.createTemporaryToken(changedUser),
        changedUser,
      ),
    ).resolves.toBe(user.id);
    await expect(await (await open(changedUser)).me()).toMatchResponse(200);
  });
});

test('one right code is not enough, and is not used up', async () => {
  const { users, open, onEmailChanged } = await setup();
  const browser = await open(users[0]);
  const codes = await browser.requestChange();

  for (const body of [
    { ...codes, currentEmailOtp: wrong(codes.currentEmailOtp) },
    { ...codes, newEmailOtp: wrong(codes.newEmailOtp) },
    { ...codes, challengeId: randomUUID() },
  ]) {
    await expect(await browser.post('/change-email', body)).toMatchResponse(
      400,
      expect.objectContaining({ reason: 'Invalid or expired code' }),
    );
  }

  expect(onEmailChanged).not.toHaveBeenCalled();
  await expect(await browser.me()).toMatchResponse(200, users[0]);

  await expect(await browser.post('/change-email', codes)).toMatchResponse(201);
});

test('the codes can not be guessed', async () => {
  const { users, open } = await setup();
  const browser = await open(users[0]);
  const codes = await browser.requestChange();

  // AUTH_OTP_MAX_ATTEMPTS
  for (let i = 0; i < 5; i++) {
    await browser.post('/change-email', {
      ...codes,
      currentEmailOtp: wrong(codes.currentEmailOtp),
    });
  }

  await expect(await browser.post('/change-email', codes)).toMatchResponse(400);
});

test('two confirmations at once change the email once', async () => {
  const tokenStorage = new MemoryTokenStorage();
  const { users, open, onEmailChanged } = await setup(tokenStorage);
  const browser = await open(users[0]);
  const codes = await browser.requestChange();

  // Both have read the change before one of them goes on
  const bothHaveRead = Promise.withResolvers<void>();
  let reads = 0;
  const get = tokenStorage.get.bind(tokenStorage);
  vi.spyOn(tokenStorage, 'get').mockImplementation(async (key) => {
    const value = await get(key);
    if (key.startsWith('change-email:')) {
      reads++;
      if (reads === 2) {
        bothHaveRead.resolve();
      }
      await bothHaveRead.promise;
    }
    return value;
  });

  const responses = await Promise.all([
    browser.post('/change-email', codes),
    browser.post('/change-email', codes),
  ]);

  expect(responses.map(({ status }) => status)).toEqual(
    expect.arrayContaining([201, 400]),
  );
  expect(onEmailChanged).toHaveBeenCalledOnce();
});

test('it only works for the user who asked', async () => {
  const { users, open, onEmailChangeRequest, onEmailChanged } = await setup();
  const anonymous = await open();
  const other = await open(users[1]);

  await expect(
    await anonymous.post('/change-email-request', { email: newEmail }),
  ).toMatchResponse(401);
  expect(onEmailChangeRequest).not.toHaveBeenCalled();

  const codes = await (await open(users[0])).requestChange();

  await expect(await anonymous.post('/change-email', codes)).toMatchResponse(
    401,
  );
  await expect(await other.post('/change-email', codes)).toMatchResponse(400);
  expect(onEmailChanged).not.toHaveBeenCalled();
});

test('a code for the change does not log in', async () => {
  const { users, open } = await setup();
  const { challengeId, newEmailOtp } = await (
    await open(users[0])
  ).requestChange();

  await expect(
    await (
      await open()
    ).post('/passwordless/login', {
      type: 'otp',
      challengeId,
      otp: newEmailOtp,
    }),
  ).toMatchResponse(401);
});

test('an error when the address is saved still ends the sessions', async () => {
  const { auth, users, open, onEmailChanged } = await setup();
  const [user] = users;
  const browser = await open(user);
  const token = await auth.createTemporaryToken(user);
  onEmailChanged.mockRejectedValueOnce(Conflict('The address is taken'));

  await expect(
    await browser.post('/change-email', await browser.requestChange()),
  ).toMatchResponse(409);

  await expect(await browser.me()).toMatchResponse(401);
  await expect(auth.verifyTemporaryToken(token, user)).rejects.toThrow(
    'Invalid token not found',
  );
});

test('a broken storage is not a wrong code', async () => {
  const tokenStorage = new MemoryTokenStorage();
  const { users, open } = await setup(tokenStorage);
  const browser = await open(users[0]);
  const codes = await browser.requestChange();
  const get = tokenStorage.get.bind(tokenStorage);
  vi.spyOn(tokenStorage, 'get').mockImplementation(async (key) => {
    if (key.startsWith('change-email:')) {
      throw new Error('storage is down');
    }
    return get(key);
  });

  await expect(await browser.post('/change-email', codes)).toMatchResponse(500);
});

test('endTemporaryTokens ends tokens and codes, but not sessions', async () => {
  const { auth, users, open } = await setup();
  const [user] = users;
  const browser = await open(user);

  // Twice: the first ones are from before there was an epoch
  for (let i = 0; i < 2; i++) {
    const token = await auth.createTemporaryToken(user);
    const { challengeId, otp } = await auth.createOtp(user);

    await auth.endTemporaryTokens(user.id);

    await expect(auth.verifyTemporaryToken(token, null)).rejects.toThrow(
      'Invalid token not found',
    );
    await expect(auth.verifyOtp(challengeId, otp, null)).rejects.toThrow(
      'Invalid OTP',
    );
  }

  await expect(await browser.me()).toMatchResponse(200);
});
