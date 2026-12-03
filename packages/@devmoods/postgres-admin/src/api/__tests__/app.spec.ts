import path from 'node:path';

import { overrideConfig } from '@devmoods/config';
import {
  after,
  before,
  createPostgres,
  errorHandler,
  impress,
  route,
} from '@devmoods/express-extras';
import { createTestClient } from '@devmoods/express-extras/vitest';

import { admin } from '../../index.js';

test('app integration', async () => {
  const postgres = createPostgres();
  const app = impress();
  app.use(before());

  app.use(
    '/admin',
    admin({
      postgres,
      indexHtml: path.resolve('./_index.html'),
      uiOptions: { title: '<Admin & "friends">' },
    }),
  );

  app.use(after());
  app.use(errorHandler());

  const client = await createTestClient(app);
  const response = await client.get('/admin');
  const html = await response.text();
  const csrfToken = html.match(
    /<meta name="csrf-token" content="([^"]+)"/,
  )?.[1];

  expect(html).toContain('<meta name="x-basename" content="admin" />');
  expect(html).toContain(
    '<title>&lt;Admin &amp; &quot;friends&quot;&gt;</title>',
  );
  expect(html).not.toContain('<title><Admin');
  expect(csrfToken).toEqual(expect.any(String));

  const tablesResponse = await client.get('/admin/api/tables');
  await expect(tablesResponse).toMatchResponse(
    200,
    expect.objectContaining({ databaseName: expect.any(String) }),
  );
  const settingsDefinition = tablesResponse.jsonData!.tables.find(
    (table: { tableId: string }) => table.tableId === 'public.settings',
  );
  expect(settingsDefinition.schema.required).not.toContain('updated_at');
  expect(settingsDefinition.schema.properties.precise_number.type).toEqual(
    'string',
  );
  expect(settingsDefinition.columnMetadata.precise_number.displayType).toEqual(
    'number',
  );
  expect(settingsDefinition.schema.properties.precise_number.default).toEqual(
    '12345678901234567890',
  );
  const translationsDefinition = tablesResponse.jsonData!.tables.find(
    (table: { tableId: string }) => table.tableId === 'public.translations',
  );
  expect(translationsDefinition.primaryKey).toBeNull();
  const identityDefinition = tablesResponse.jsonData!.tables.find(
    (table: { tableId: string }) => table.tableId === 'public.identity_items',
  );
  expect(identityDefinition.schema.properties).not.toHaveProperty('id');
  expect(identityDefinition.schema.properties).not.toHaveProperty('doubled');
  expect(identityDefinition.schema.required).not.toContain('created_at');
  const postsDefinition = tablesResponse.jsonData!.tables.find(
    (table: { tableId: string }) => table.tableId === 'public.posts',
  );
  expect(postsDefinition.belongsTo).toHaveLength(2);
  expect(postsDefinition.columnMetadata.editor_id).toMatchObject({
    nullable: true,
    foreignKeys: [{ table: 'users', tableId: 'public.users', column: 'id' }],
  });
  expect(tablesResponse.jsonData!.tables).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ tableId: 'public.settings' }),
      expect.objectContaining({ tableId: 'audit.settings' }),
    ]),
  );
  await expect(
    client.get('/admin/api/tables/users?limit=1'),
  ).resolves.toMatchResponse(200);

  const headers = { 'X-CSRF-Token': csrfToken! };
  await expect(
    client.post('/admin/api/tables/public.settings', {
      headers,
      body: JSON.stringify({
        key: 'site-theme',
        value: { color: 'blue' },
      }),
    }),
  ).resolves.toMatchResponse(
    200,
    expect.objectContaining({
      key: 'site-theme',
      value: { color: 'blue' },
    }),
  );

  await expect(
    client.get('/admin/api/tables/public.settings/site-theme'),
  ).resolves.toMatchResponse(
    200,
    expect.objectContaining({
      key: 'site-theme',
      value: { color: 'blue' },
    }),
  );

  await expect(
    client.put('/admin/api/tables/public.settings/site-theme', {
      headers,
      body: JSON.stringify({
        key: 'changed-key-is-ignored',
        value: { color: 'green' },
      }),
    }),
  ).resolves.toMatchResponse(
    200,
    expect.objectContaining({
      key: 'site-theme',
      value: { color: 'green' },
    }),
  );

  await expect(
    client.delete('/admin/api/tables/public.settings/site-theme', { headers }),
  ).resolves.toMatchResponse(204);

  await expect(
    client.post('/admin/api/tables/public.identity_items', {
      headers,
      body: JSON.stringify({ id: '99', doubled: 999 }),
    }),
  ).resolves.toMatchResponse(
    200,
    expect.objectContaining({ base: 2, doubled: 4 }),
  );

  await expect(
    client.post('/admin/api/tables/audit.settings', {
      headers,
      body: JSON.stringify({ key: 'event', value: 'created' }),
    }),
  ).resolves.toMatchResponse(
    200,
    expect.objectContaining({ key: 'event', value: 'created' }),
  );

  await postgres.query(
    "INSERT INTO users (name) VALUES ('Hanse'), ('Editor'); INSERT INTO posts (user_id, editor_id, title) VALUES (1, 2, 'Hello')",
  );
  await expect(
    client.get('/admin/api/tables/public.posts?order=editor__name'),
  ).resolves.toMatchResponse(
    200,
    expect.arrayContaining([
      expect.objectContaining({
        title: 'Hello',
        user__name: 'Hanse',
        editor__name: 'Editor',
      }),
    ]),
  );

  await expect(
    client.get('/admin/api/tables/public.users/suggestions/id'),
  ).resolves.toMatchResponse(
    200,
    expect.arrayContaining([
      expect.objectContaining({ name: 'Hanse' }),
      expect.objectContaining({ name: 'Editor' }),
    ]),
  );

  await expect(
    client.get('/admin/api/tables/public.posts?limit=501'),
  ).resolves.toMatchResponse(400);

  await expect(
    client.put('/admin/api/tables/public.users/1', {
      headers,
      body: JSON.stringify({ id: 999 }),
    }),
  ).resolves.toMatchResponse(400);

  await expect(
    client.get('/admin/api/tables/public.users/999999'),
  ).resolves.toMatchResponse(404);
});

test('the page replaces an invalid CSRF cookie and keeps a valid one', async () => {
  const app = impress();
  app.use(before({ csrf: { cookieName: 'csrf-cookie' } }));
  app.use('/admin', admin({ indexHtml: path.resolve('./_index.html') }));
  app.post(
    '/w',
    route(() => [201, {}]),
  );
  app.use(after());
  app.use(errorHandler());

  const client = await createTestClient(app);
  const getPage = async () => {
    const response = await client.get('/admin');
    expect(response.status).toEqual(200);
    const html = await response.text();
    const token = html.match(/name="csrf-token" content="(\w+)"/)![1];
    return { token, url: response.url };
  };
  const post = (token: string) =>
    client.post('/w', { headers: { 'X-CSRF-Token': token } });

  const { token, url } = await getPage();
  expect((await getPage()).token).toEqual(token);
  await expect(post(token)).resolves.toMatchResponse(201);

  await client.cookieJar.setCookie('csrf-cookie=old|cookie; Path=/', url);
  await expect(post('old')).resolves.toMatchResponse(403);

  const page = await getPage();
  expect(page.token).not.toEqual(token);
  await expect(post(page.token)).resolves.toMatchResponse(201);
});

test('every other GET gets the page, other methods do not', async () => {
  const app = impress();
  app.use(before());
  app.use('/admin', admin({ indexHtml: path.resolve('./_index.html') }));
  app.post(
    '/admin/tables/users',
    route(() => [201, {}]),
  );
  app.use(after());
  app.use(errorHandler());

  const client = await createTestClient(app);
  const response = await client.get('/admin/tables/users');
  expect(response.status).toEqual(200);
  expect(await response.text()).toContain('name="csrf-token"');
  // Not taken by the page, so the next handler gets it
  await expect(client.post('/admin/tables/users')).resolves.toMatchResponse(
    201,
  );
});

test("the page needs no CSRF_SECRET with strategy: 'fetch-metadata'", async () => {
  const resetConfig = overrideConfig({ CSRF_SECRET: '' });
  try {
    const app = impress();
    app.use(before({ csrf: { strategy: 'fetch-metadata' } }));
    app.use('/admin', admin({ indexHtml: path.resolve('./_index.html') }));
    app.post(
      '/w',
      route(() => [201, {}]),
    );
    app.use(after());
    app.use(errorHandler());

    const client = await createTestClient(app);
    const response = await client.get('/admin');
    expect(response.status).toEqual(200);
    expect(await response.text()).toContain('name="csrf-token" content=""');
    // The admin client sends the empty token, which is not read.
    await expect(
      client.post('/w', {
        headers: { 'X-CSRF-Token': '', 'Sec-Fetch-Site': 'same-origin' },
      }),
    ).resolves.toMatchResponse(201);
    await expect(
      client.post('/w', { headers: { 'Sec-Fetch-Site': 'cross-site' } }),
    ).resolves.toMatchResponse(403);
  } finally {
    resetConfig();
  }
});
