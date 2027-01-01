import { randomUUID } from 'node:crypto';

import type * as ExpressExtras from '@devmoods/express-extras';

import { sql } from '@devmoods/express-extras';

import type * as JobsModule from '../api/jobs.js';

import { createApp } from './utils.js';

import { sendEmailJob } from '../api/jobs.js';
import { postgres } from '../api/setup.js';
import { createUser } from '../api/users.js';

// Hashing a password is slow. A request that holds a database connection
// while it does, makes other requests wait for one.

type PasswordOptions = Parameters<
  typeof ExpressExtras.EmailAndPasswordAuthProvider
>[0];

const mocks = vi.hoisted(() => ({
  options: undefined as unknown as PasswordOptions,
  onHash: undefined as (() => void) | undefined,
}));

vi.mock('@devmoods/express-extras', async (importOriginal) => {
  const original = await importOriginal<typeof ExpressExtras>();
  return {
    ...original,
    EmailAndPasswordAuthProvider: (options: PasswordOptions) => {
      mocks.options = options;
      return original.EmailAndPasswordAuthProvider(options as never);
    },
    hashPassword: (password: string) => {
      mocks.onHash?.();
      return original.hashPassword(password);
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

const connectionsInUse = () => {
  const pool = postgres.getCurrentPool();
  return pool.totalCount - pool.idleCount;
};

const emails: string[] = [];

const newEmail = () => {
  const email = `${randomUUID()}@example.com`;
  emails.push(email);
  return email;
};

const countUsers = async (email: string) => {
  const { count } = await postgres.get<{ count: number }>(
    sql`SELECT count(*)::int AS count FROM users WHERE email = ${email}`,
  );
  return count;
};

// Not in a transaction like other tests: it would hold a connection itself
afterEach(async () => {
  mocks.onHash = undefined;
  await postgres.query(sql`DELETE FROM users WHERE email = ANY(${emails})`);
  emails.length = 0;
});

test('a login holds no database connection while it checks the password', async () => {
  const email = newEmail();
  const user = await createUser({ name: 'Test', email, password: 'password' });
  const inUse: number[] = [];

  const loggedIn = await mocks.options.login(email, async (hash) => {
    inUse.push(connectionsInUse());
    return hash;
  });

  expect(loggedIn).toEqual(user);
  expect(inUse).toEqual([0]);
});

test('a login saves the new hash of an old password', async () => {
  const email = newEmail();
  await createUser({ name: 'Test', email, password: 'password' });

  await mocks.options.login(email, async () => 'new hash');

  await expect(
    postgres.get(sql`SELECT password FROM users WHERE email = ${email}`),
  ).resolves.toEqual({ password: 'new hash' });
});

test('a sign-up holds no database connection while it hashes the password', async () => {
  const email = newEmail();
  const visitor = await (await createApp()).visit();
  const inUse: number[] = [];
  mocks.onHash = () => inUse.push(connectionsInUse());

  const response = await visitor.post('/api/v1/users', {
    name: 'Test',
    email,
    password: 'password',
  });

  await expect(response).toMatchResponse(
    201,
    expect.objectContaining({ email }),
  );
  expect(inUse).toEqual([0]);
  expect(await countUsers(email)).toBe(1);
});

test('a sign-up is not saved when the email can not be sent', async () => {
  const email = newEmail();
  const visitor = await (await createApp()).visit();
  vi.mocked(sendEmailJob.delay).mockRejectedValueOnce(
    new Error('Faktory is down'),
  );

  const response = await visitor.post('/api/v1/users', {
    name: 'Test',
    email,
    password: 'password',
  });

  await expect(response).toMatchResponse(500);
  expect(await countUsers(email)).toBe(0);
});
