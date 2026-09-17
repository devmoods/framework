import path from 'node:path';

import {
  after,
  before,
  createPostgres,
  errorHandler,
  impress,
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
  expect(tablesResponse).toMatchResponse(
    200,
    expect.objectContaining({ databaseName: expect.any(String) }),
  );
  const settingsDefinition = tablesResponse.jsonData!.tables.find(
    (table: { tableName: string }) => table.tableName === 'settings',
  );
  expect(settingsDefinition.schema.required).not.toContain('updated_at');
  expect(settingsDefinition.schema.properties.precise_number.type).toEqual(
    'string',
  );
  expect(settingsDefinition.columnMetadata.precise_number.displayType).toEqual(
    'number',
  );
  const translationsDefinition = tablesResponse.jsonData!.tables.find(
    (table: { tableName: string }) => table.tableName === 'translations',
  );
  expect(translationsDefinition.primaryKey).toBeNull();

  const headers = { 'X-CSRF-Token': csrfToken! };
  await expect(
    client.post('/admin/api/tables/settings', {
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
    client.get('/admin/api/tables/settings/site-theme'),
  ).resolves.toMatchResponse(
    200,
    expect.objectContaining({
      key: 'site-theme',
      value: { color: 'blue' },
    }),
  );

  await expect(
    client.put('/admin/api/tables/settings/site-theme', {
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
    client.delete('/admin/api/tables/settings/site-theme', { headers }),
  ).resolves.toMatchResponse(204);

  await postgres.query(
    "INSERT INTO users (name) VALUES ('Hanse'); INSERT INTO posts (user_id, title) VALUES (1, 'Hello')",
  );
  await expect(
    client.get('/admin/api/tables/posts?order=user__name'),
  ).resolves.toMatchResponse(
    200,
    expect.arrayContaining([
      expect.objectContaining({ title: 'Hello', user__name: 'Hanse' }),
    ]),
  );

  await expect(
    client.get('/admin/api/tables/posts?limit=501'),
  ).resolves.toMatchResponse(400);

  await expect(
    client.put('/admin/api/tables/users/1', {
      headers,
      body: JSON.stringify({ id: 999 }),
    }),
  ).resolves.toMatchResponse(400);
});
