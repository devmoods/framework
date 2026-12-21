import path from 'node:path';

import { overrideConfig } from '@devmoods/config';
import {
  after,
  before,
  createPostgres,
  errorHandler,
  impress,
  route,
  sql,
} from '@devmoods/express-extras';
import { createTestClient } from '@devmoods/express-extras/vitest';
import { afterAll } from 'vitest';

import { admin } from '../../index.js';
import { EXACT_COUNT_LIMIT } from '../rowCounts.js';

const postgres = createPostgres();

afterAll(async () => {
  await postgres.end();
});

test('app integration', async () => {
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
  expect(html).toContain('<base href="/admin/" />');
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
  app.use(
    '/admin',
    admin({ postgres, indexHtml: path.resolve('./_index.html') }),
  );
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
  app.use(
    '/admin',
    admin({ postgres, indexHtml: path.resolve('./_index.html') }),
  );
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
    app.use(
      '/admin',
      admin({ postgres, indexHtml: path.resolve('./_index.html') }),
    );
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

function createAdminApp(basename = '/admin') {
  const app = impress();
  app.use(before());
  app.use(
    basename,
    admin({ postgres, basename, indexHtml: path.resolve('./_index.html') }),
  );
  app.use(after());
  app.use(errorHandler());
  return app;
}

test('the page sets <base href> to the mount path, also on nested URLs', async () => {
  const client = await createTestClient(createAdminApp('/admin/'));
  const html = await client
    .get('/admin/public.users/edit/1')
    .then((r) => r.text());

  expect(html).toContain('<base href="/admin/" />');

  const rootClient = await createTestClient(createAdminApp('/'));
  const rootHtml = await rootClient.get('/').then((r) => r.text());

  expect(rootHtml).toContain('<base href="/" />');
});

test('search matches % and _ as text, not as wildcards', async () => {
  await postgres.query(
    "CREATE TABLE search_items (id serial PRIMARY KEY, name text NOT NULL); INSERT INTO search_items (name) VALUES ('a_b'), ('axb'), ('100%'), ('1000')",
  );
  try {
    const client = await createTestClient(createAdminApp());
    const search = async (text: string) => {
      const response = await client.get(
        `/admin/api/tables/public.search_items?search=${encodeURIComponent(text)}`,
      );

      expect(response.status).toEqual(200);

      return (response.jsonData as { name: string }[]).map((r) => r.name);
    };

    expect(await search('a_b')).toEqual(['a_b']);
    expect(await search('100%')).toEqual(['100%']);
    expect(await search('axb')).toEqual(['axb']);
  } finally {
    await postgres.query('DROP TABLE search_items');
  }
});

test('big tables get the planner estimate, small tables are counted', async () => {
  await postgres.query(sql`
    CREATE SCHEMA counts;
    CREATE TABLE counts.small (id int);
    INSERT INTO counts.small VALUES (1), (2), (3);
    CREATE TABLE counts.never_analyzed (id int);
  `);
  try {
    await postgres.query(sql`
      CREATE TABLE counts.big AS
        SELECT generate_series(1, ${EXACT_COUNT_LIMIT}::int) AS id
    `);
    await postgres.query('ANALYZE counts.big');
    // Autovacuum never analyzes the parent, only the partitions.
    await postgres.query(sql`
      CREATE TABLE counts.parted (id int) PARTITION BY RANGE (id)
    `);
    // DDL takes no parameters.
    await postgres.query(
      `CREATE TABLE counts.parted_1 PARTITION OF counts.parted FOR VALUES FROM (1) TO (${EXACT_COUNT_LIMIT + 1})`,
    );
    await postgres.query(sql`
      INSERT INTO counts.parted SELECT generate_series(1, ${EXACT_COUNT_LIMIT}::int)
    `);
    await postgres.query('ANALYZE counts.parted_1');
    await postgres.query(sql`
      CREATE TABLE counts.parted_empty (id int) PARTITION BY RANGE (id)
    `);

    const client = await createTestClient(createAdminApp());
    const response = await client.get('/admin/api/tables');

    expect(response.status).toEqual(200);

    const { rowCounts, estimatedRowCounts } = response.jsonData!;

    expect(rowCounts['counts.big']).toEqual(EXACT_COUNT_LIMIT);
    expect(rowCounts['counts.small']).toEqual(3);
    expect(rowCounts['counts.never_analyzed']).toEqual(0);
    expect(estimatedRowCounts).toContain('counts.big');
    expect(rowCounts['counts.parted']).toEqual(EXACT_COUNT_LIMIT);
    expect(estimatedRowCounts).toContain('counts.parted');
    expect(rowCounts['counts.parted_empty']).toEqual(0);
    expect(estimatedRowCounts).not.toContain('counts.parted_empty');
    expect(estimatedRowCounts).not.toContain('counts.small');
    expect(estimatedRowCounts).not.toContain('counts.never_analyzed');
    expect(rowCounts.users).toEqual(rowCounts['public.users']);
  } finally {
    await postgres.query('DROP SCHEMA counts CASCADE');
  }
});

test('updated_at is set to now, unless the user changed it', async () => {
  const client = await createTestClient(createAdminApp());
  const page = await client.get('/admin').then((r) => r.text());
  const headers = {
    'X-CSRF-Token': page.match(/name="csrf-token" content="(\w+)"/)![1],
  };
  const long_ago = '2020-01-01T00:00:00.000Z';
  await postgres.query(
    sql`INSERT INTO settings (key, value, updated_at) VALUES ('timestamps', '1', ${long_ago})`,
  );
  try {
    const put = async (body: Record<string, unknown>) => {
      const response = await client.put(
        '/admin/api/tables/public.settings/timestamps',
        { headers, body: JSON.stringify(body) },
      );

      expect(response.status).toEqual(200);

      return response.jsonData!.updated_at as string;
    };

    // Unchanged: the form sends back the value it got.
    const unchanged = await put({ value: 2, updated_at: long_ago });

    expect(new Date(unchanged).getTime()).toBeGreaterThan(
      new Date(long_ago).getTime(),
    );

    const changed = '2021-06-01T12:00:00.000Z';

    expect(await put({ value: 3, updated_at: changed })).toEqual(changed);

    const missing = await put({ value: 4 });

    expect(new Date(missing).getTime()).toBeGreaterThan(
      new Date(changed).getTime(),
    );
  } finally {
    await postgres.query("DELETE FROM settings WHERE key = 'timestamps'");
  }
});
