import { config } from '@devmoods/config';
import { createTestPasskeys } from '@devmoods/express-extras/vitest';
import { sql } from '@devmoods/postgres';
import { testIsolation } from '@devmoods/postgres/vitest';

import type * as JobsModule from '../api/jobs.js';

import { createApp, createUser } from './utils.js';

import { sendEmailJob } from '../api/jobs.js';
import { getPasskey, setPasskeyUsed } from '../api/passkeys.js';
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
    expect((await browser.send('delete', path)).status).toBe(404);
    expect((await browser.logIn()).status).toBe(401);
  }),
);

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
    expect((await kari.send('delete', path)).status).toBe(404);
    expect((await nobody.send('get', '/passkeys')).status).toBe(401);
    expect((await nobody.send('delete', path)).status).toBe(401);
    expect((await ola.logIn()).status).toBe(201);
  }),
);
