import { config } from '@devmoods/config';
import { createTestPasskeys } from '@devmoods/express-extras/vitest';
import { sql } from '@devmoods/postgres';
import { testIsolation } from '@devmoods/postgres/vitest';

import type * as JobsModule from '../api/jobs.js';

import { createApp, createUser } from './utils.js';

import { auth } from '../api/auth.js';
import { passkeyRateLimit } from '../api/index.js';
import { sendEmailJob } from '../api/jobs.js';
import { getPasskey, setPasskeyUsed } from '../api/passkeys.js';
import { postgres } from '../api/setup.js';
import { type User } from '../api/users.js';
import { live } from '../fate/live.js';

vi.mock('../api/jobs.js', async (importOriginal) => {
  const original = await importOriginal<typeof JobsModule>();
  return {
    ...original,
    sendEmailJob: { ...original.sendEmailJob, delay: vi.fn() },
  };
});

const isolate = testIsolation(postgres);

afterEach(async () => {
  await passkeyRateLimit.clearAll();
});

/** A browser of `user`, on a device with passkeys. */
async function openBrowser(
  app: Awaited<ReturnType<typeof createApp>>,
  user?: User,
) {
  const { client, headers } = await app.open(user);
  const device = createTestPasskeys({ origin: config.PUBLIC_URL });

  const send = async (
    method: 'get' | 'post' | 'delete',
    path: string,
    body?: unknown,
  ) =>
    client[method]<any>(`/api/v1${path}`, {
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });

  return {
    device,
    headers,
    send,
    async addPasskey() {
      const options = await send('post', '/auth/passkey/register-options');
      return send(
        'post',
        '/auth/passkey/register',
        device.create(options.jsonData),
      );
    },
    async logIn() {
      const options = await send('post', '/auth/passkey/login-options');
      return send('post', '/auth/passkey/login', device.get(options.jsonData));
    },
  };
}

test(
  'a passkey is added, tells the user by email, and logs in until it is deleted',
  isolate.transaction(async () => {
    const ola = await createUser('Ola');
    const browser = await openBrowser(await createApp(), ola);

    const added = await browser.addPasskey();

    expect(added.status).toBe(201);
    expect(sendEmailJob.delay).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        to: ola.email,
        subject: 'A passkey was added to your Dugnad account',
      }),
    );
    expect((await browser.send('get', '/passkeys')).jsonData).toEqual([
      {
        id: added.jsonData.id,
        createdAt: expect.any(String),
        lastUsedAt: null,
      },
    ]);

    // Twice: the counter and the time are saved after each login
    expect((await browser.logIn()).status).toBe(201);
    expect((await browser.logIn()).status).toBe(201);

    const { jsonData } = await browser.send('get', '/passkeys');

    expect(jsonData[0].lastUsedAt).toEqual(expect.any(String));

    const path = `/passkeys/${added.jsonData.id}`;

    expect((await browser.send('delete', path)).status).toBe(204);
    expect((await browser.logIn()).status).toBe(401);
  }),
);

test(
  'to delete a passkey logs out all other devices, but not this one',
  isolate.transaction(async () => {
    const app = await createApp();
    const ola = await createUser('Ola');
    const browser = await openBrowser(app, ola);
    const thief = await openBrowser(app, ola);
    const kari = await openBrowser(app, await createUser('Kari'));
    const { jsonData } = await thief.addPasskey();
    const path = `/passkeys/${jsonData.id}`;

    const deleted = await browser.send('delete', path);

    expect(deleted.status).toBe(204);
    expect((await thief.send('get', '/passkeys')).status).toBe(401);
    expect((await thief.logIn()).status).toBe(401);
    expect((await kari.send('get', '/passkeys')).status).toBe(200);

    // The new session of this device is in its cookie
    delete browser.headers['Authorization'];

    expect((await browser.send('get', '/passkeys')).jsonData).toEqual([]);
    // Sent again, like from another tab
    expect((await browser.send('delete', path)).status).toBe(204);
    expect((await browser.send('get', '/passkeys')).status).toBe(200);
  }),
);

test(
  'a passkey stays when the other devices could not be logged out',
  isolate.transaction(async () => {
    const browser = await openBrowser(await createApp(), await createUser());
    const { jsonData } = await browser.addPasskey();
    const path = `/passkeys/${jsonData.id}`;
    vi.spyOn(auth, 'endSessions').mockRejectedValueOnce(new Error('no redis'));

    expect((await browser.send('delete', path)).status).toBe(500);
    expect((await browser.send('get', '/passkeys')).jsonData).toHaveLength(1);

    expect((await browser.send('delete', path)).status).toBe(204);
    expect(await getPasskey(jsonData.id)).toBeNull();
  }),
);

test(
  'live views are closed after the new session is made, also when that fails',
  isolate.transaction(async () => {
    const browser = await openBrowser(await createApp(), await createUser());
    const steps: string[] = [];
    vi.spyOn(live, 'closeStreams').mockImplementation(() => {
      steps.push('closeStreams');
    });
    vi.spyOn(auth, 'createSession').mockImplementationOnce(async () => {
      steps.push('createSession');
      throw new Error('no redis');
    });

    expect((await browser.send('delete', '/passkeys/any')).status).toBe(500);
    expect(steps).toEqual(['createSession', 'closeStreams']);
  }),
);

test(
  'a passkey that is deleted during the login makes no session',
  isolate.transaction(async () => {
    const browser = await openBrowser(await createApp(), await createUser());
    const { jsonData } = await browser.addPasskey();
    const passkey = (await getPasskey(jsonData.id))!;
    await browser.send('delete', `/passkeys/${jsonData.id}`);

    await expect(setPasskeyUsed(passkey, 1)).rejects.toMatchObject({
      status: 401,
    });
  }),
);

test('asking to log in with a passkey has a limit', async () => {
  const browser = await openBrowser(await createApp());
  const ask = () => browser.send('post', '/auth/passkey/login-options');

  for (let i = 0; i < 60; i++) {
    expect((await ask()).status).toBe(200);
  }

  expect((await ask()).status).toBe(429);
});

test(
  'the counter of a security key is saved, and a copy of the key is found',
  isolate.transaction(async () => {
    const browser = await openBrowser(await createApp(), await createUser());
    // More than an integer column can hold
    browser.device.options.counter = 3_000_000_000;
    const { jsonData } = await browser.addPasskey();
    browser.device.options.counter = 3_000_000_001;

    expect((await browser.logIn()).status).toBe(201);

    // An older login that is saved last
    await setPasskeyUsed((await getPasskey(jsonData.id))!, 3_000_000_000);

    expect(
      await postgres.first(sql`SELECT counter::text FROM passkeys`),
    ).toEqual({ counter: '3000000001' });
    expect((await browser.logIn()).status).toBe(401);
  }),
);

test(
  'the passkeys of others can not be seen or deleted',
  isolate.transaction(async () => {
    const app = await createApp();
    const ola = await openBrowser(app, await createUser('Ola'));
    const kari = await openBrowser(app, await createUser('Kari'));
    const nobody = await openBrowser(app);
    const { jsonData } = await ola.addPasskey();
    const path = `/passkeys/${jsonData.id}`;

    expect((await kari.send('get', '/passkeys')).jsonData).toEqual([]);
    // Only logs out the other devices of Kari
    expect((await kari.send('delete', path)).status).toBe(204);
    expect((await nobody.send('get', '/passkeys')).status).toBe(401);
    expect((await nobody.send('delete', path)).status).toBe(401);
    expect((await ola.logIn()).status).toBe(201);
  }),
);
