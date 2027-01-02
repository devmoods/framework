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
  type SqlStatement,
} from '@devmoods/express-extras';
import { createTestClient } from '@devmoods/express-extras/vitest';
import { afterAll } from 'vitest';

import { admin } from '../../index.js';
import { SUGGESTION_LIMIT } from '../../types.js';
import { EXACT_COUNT_LIMIT } from '../rowCounts.js';

const postgres = createPostgres();

interface PlanNode {
  'Node Type': string;
  'Actual Rows': number;
  'Join Type'?: string;
  Plans?: PlanNode[];
}

function findJoins(node: PlanNode): PlanNode[] {
  const below = (node.Plans ?? []).flatMap(findJoins);

  return node['Join Type'] ? [node, ...below] : below;
}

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
  ).resolves.toMatchResponse(200, [{ id: 1 }, { id: 2 }]);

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

test('the page has the name of the database, if the URL has one', async () => {
  const databaseMeta = async (url: string) => {
    const db = createPostgres({ url });
    const app = impress();
    app.use(before());
    app.use(
      '/admin',
      admin({ postgres: db, indexHtml: path.resolve('./_index.html') }),
    );
    const client = await createTestClient(app);
    const response = await client.get('/admin');
    await db.end();

    return (await response.text()).match(/<meta name="x-database".*>/)?.[0];
  };

  expect(await databaseMeta('postgresql://localhost/a$&b')).toBe(
    '<meta name="x-database" content="a$&amp;b" />',
  );
  expect(await databaseMeta('not a url')).toBe(
    '<meta name="x-database" content="" />',
  );
});

test('?schema=fresh uses the columns as they are now', async () => {
  await postgres.query(
    'CREATE TABLE fresh_items (id serial PRIMARY KEY); INSERT INTO fresh_items DEFAULT VALUES',
  );

  try {
    const client = await createTestClient(createAdminApp());
    const url = '/admin/api/tables/public.fresh_items?order=name';
    await client.get('/admin/api/tables');
    await postgres.query(
      "ALTER TABLE fresh_items ADD COLUMN name text DEFAULT 'new'",
    );

    await expect(client.get(url)).resolves.toMatchResponse(400);
    await expect(client.get(`${url}&schema=fresh`)).resolves.toMatchResponse(
      200,
      [{ id: 1, name: 'new' }],
    );
    await expect(client.get(`${url}&schema=old`)).resolves.toMatchResponse(400);
  } finally {
    await postgres.query('DROP TABLE fresh_items');
  }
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

describe('rows to pick for a foreign key', () => {
  beforeAll(async () => {
    await postgres.query(sql`
      CREATE SCHEMA crew;
      CREATE TABLE crew.members (
        id integer PRIMARY KEY,
        first_name text,
        last_name text,
        password text NOT NULL DEFAULT 'secret'
      );
      INSERT INTO crew.members (id, first_name, last_name)
        SELECT 1000 + n, 'Anna', 'Berg' FROM generate_series(1, 600) n;
      INSERT INTO crew.members (id, first_name, last_name) VALUES
        (5001, 'Ada', 'Lovelace'),
        (5002, 'Ada', NULL),
        (5003, '100%', 'a_b'),
        (5004, NULL, 'Lovelace'),
        (5005, 'Ann', 'Berg');
    `);
  });

  afterAll(async () => {
    await postgres.query('DROP SCHEMA IF EXISTS crew CASCADE');
  });

  const suggest = async (params: string[][]) => {
    const client = await createTestClient(createAdminApp());
    const query = new URLSearchParams([
      ['columns', 'first_name'],
      ['columns', 'last_name'],
      ...params,
    ]);
    return client.get(
      `/admin/api/tables/crew.members/suggestions/id?${query.toString()}`,
    );
  };

  const search = async (text: string) => {
    const response = await suggest([['search', text]]);

    expect(response.status).toEqual(200);

    return (response.jsonData as { id: number }[]).map((row) => row.id);
  };

  test('gives the first rows, with only the key and the asked columns', async () => {
    const { jsonData: rows } = await suggest([]);

    expect(rows).toHaveLength(SUGGESTION_LIMIT);
    expect(rows[0]).toEqual({
      id: 1001,
      first_name: 'Anna',
      last_name: 'Berg',
    });
  });

  test('searches the whole table, and each word must match', async () => {
    expect(await search('ada')).toEqual([5001, 5002]);
    expect(await search(' lovelace  ADA ')).toEqual([5001]);
    expect(await search('lovelace')).toEqual([5001, 5004]);
    expect(await search('ada berg')).toEqual([]);
    expect(await search('5002')).toEqual([5002]);
    expect(await search('100%')).toEqual([5003]);
    expect(await search('a_b')).toEqual([5003]);
    expect(await search('%')).toEqual([5003]);
    expect(await search('  ')).toHaveLength(SUGGESTION_LIMIT);
  });

  test('the key matches from its start, or anywhere when it is in the label', async () => {
    expect(await search('500')).toEqual([5001, 5002, 5003, 5004, 5005]);
    expect(await search('002')).toEqual([]);

    const response = await suggest([
      ['columns', 'id'],
      ['search', '002'],
    ]);

    expect((response.jsonData as { id: number }[])[0].id).toEqual(1002);
  });

  test('does not search the columns that were not asked for', async () => {
    expect(await search('secret')).toEqual([]);
  });

  test('an exact match comes first, also with a NULL in another column', async () => {
    expect((await search('ann')).slice(0, 2)).toEqual([5005, 1001]);
    expect((await search('berg ann')).slice(0, 2)).toEqual([5005, 1001]);
    expect((await search('berg')).slice(0, 2)).toEqual([1001, 1002]);
  });

  test('finds a row by its key', async () => {
    await expect(suggest([['value', '5002']])).resolves.toMatchResponse(200, [
      { id: 5002, first_name: 'Ada', last_name: null },
    ]);
    await expect(suggest([['value', '1']])).resolves.toMatchResponse(200, []);
  });

  test('a column that does not exist gives 400', async () => {
    await expect(suggest([['columns', 'nope']])).resolves.toMatchResponse(400);

    const client = await createTestClient(createAdminApp());

    await expect(
      client.get('/admin/api/tables/crew.members/suggestions/nope'),
    ).resolves.toMatchResponse(400);
  });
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

describe('rows that point to a row', () => {
  beforeAll(async () => {
    await postgres.query(sql`
      CREATE SCHEMA hotel;
      CREATE TABLE hotel.guests (
        id bigint PRIMARY KEY,
        email text UNIQUE,
        referrer_id bigint REFERENCES hotel.guests (id) ON DELETE SET NULL,
        UNIQUE (id, email)
      );
      CREATE TABLE hotel.bookings (
        id integer PRIMARY KEY,
        guest_id bigint NOT NULL REFERENCES hotel.guests (id) ON DELETE CASCADE,
        payer_id integer DEFAULT 1 REFERENCES hotel.guests (id) ON DELETE SET DEFAULT,
        note text
      );
      CREATE TABLE hotel.mails (
        id integer PRIMARY KEY,
        email text REFERENCES hotel.guests (email)
      );
      CREATE TABLE hotel.keys (a integer, b integer, PRIMARY KEY (a, b));
      CREATE TABLE hotel.two_column_keys (
        guest_id bigint,
        email text,
        FOREIGN KEY (guest_id, email) REFERENCES hotel.guests (id, email)
      );
      CREATE TABLE hotel.visits (
        guest_id bigint REFERENCES hotel.guests (id) ON DELETE RESTRICT,
        day integer
      ) PARTITION BY RANGE (day);
      CREATE TABLE hotel.visits_1 PARTITION OF hotel.visits
        FOR VALUES FROM (1) TO (10);
      INSERT INTO hotel.guests VALUES
        (1, 'ann@example.com', NULL),
        (2, NULL, 1),
        (3000000000, 'big@example.com', NULL);
      INSERT INTO hotel.bookings VALUES
        (1, 1, 2, 'sea view'), (2, 1, NULL, 'late'), (3, 2, NULL, 'sea view');
      INSERT INTO hotel.mails VALUES (1, 'ann@example.com'), (2, NULL);
      INSERT INTO hotel.visits VALUES (1, 1), (1, 2), (1, 3);
    `);
  });

  afterAll(async () => {
    await postgres.query('DROP SCHEMA IF EXISTS hotel CASCADE');
  });

  const get = async (url: string) => {
    const client = await createTestClient(createAdminApp());
    return client.get(`/admin/api/${url}`);
  };

  const getJson = async (url: string) => {
    const response = await get(url);

    expect(response.status).toEqual(200);

    return response.jsonData as any;
  };

  const rows = (count: number) => ({ count, isLimited: false });

  test('gives each foreign key with its count and delete rule', async () => {
    // Not the partition, which has a copy of the foreign key, and not the
    // foreign key of two columns.
    expect(await getJson('tables/hotel.guests/references/1')).toEqual([
      {
        tableId: 'hotel.bookings',
        column: 'guest_id',
        value: '1',
        onDelete: 'delete',
        rows: rows(2),
      },
      {
        tableId: 'hotel.bookings',
        column: 'payer_id',
        value: '1',
        onDelete: 'set-default',
        rows: rows(0),
      },
      {
        tableId: 'hotel.guests',
        column: 'referrer_id',
        value: '1',
        onDelete: 'set-null',
        rows: rows(1),
      },
      {
        tableId: 'hotel.mails',
        column: 'email',
        value: 'ann@example.com',
        onDelete: 'stop',
        rows: rows(1),
      },
      {
        tableId: 'hotel.visits',
        column: 'guest_id',
        value: '1',
        onDelete: 'stop',
        rows: rows(3),
      },
    ]);
  });

  test('leaves out a key that is NULL in the row', async () => {
    const references = await getJson('tables/hotel.guests/references/2');

    expect(references).toHaveLength(4);
    expect(references).not.toContainEqual(
      expect.objectContaining({ tableId: 'hotel.mails' }),
    );
  });

  test('a key can be too big for the column that points to it', async () => {
    expect(
      await getJson('tables/hotel.guests/references/3000000000'),
    ).toContainEqual(
      expect.objectContaining({ column: 'payer_id', rows: rows(0) }),
    );
  });

  test('a table that nothing points to gives an empty list', async () => {
    expect(await getJson('tables/hotel.bookings/references/1')).toEqual([]);
  });

  test('a row that does not exist gives 404, and no primary key 400', async () => {
    await expect(
      get('tables/hotel.guests/references/9'),
    ).resolves.toMatchResponse(404);
    await expect(
      get('tables/hotel.keys/references/1'),
    ).resolves.toMatchResponse(400);
  });

  test('a big table is counted up to the limit, and only with an index', async () => {
    await postgres.query(sql`
      CREATE TABLE hotel.rooms (id integer PRIMARY KEY);
      INSERT INTO hotel.rooms VALUES (1);
      CREATE TABLE hotel.nights (guest_id bigint, payer_id bigint, room_id integer);
    `);
    await postgres.query(sql`
      INSERT INTO hotel.nights
        SELECT 1, 1, 1
        FROM generate_series(1, ${EXACT_COUNT_LIMIT + 5}::int)
    `);
    // None of the indexes finds all rows of a payer.
    await postgres.query(sql`
      CREATE INDEX ON hotel.nights (guest_id, payer_id);
      CREATE INDEX ON hotel.nights (payer_id) WHERE guest_id = 2;
      ALTER TABLE hotel.nights
        ADD FOREIGN KEY (guest_id) REFERENCES hotel.guests (id),
        ADD FOREIGN KEY (payer_id) REFERENCES hotel.guests (id),
        ADD FOREIGN KEY (room_id) REFERENCES hotel.rooms (id);
    `);
    await postgres.query('ANALYZE hotel.nights');

    const getNights = async () =>
      (await getJson('tables/hotel.guests/references/1')).filter(
        (r: { tableId: string }) => r.tableId === 'hotel.nights',
      );

    expect(await getNights()).toMatchObject([
      {
        column: 'guest_id',
        rows: { count: EXACT_COUNT_LIMIT, isLimited: true },
      },
      { column: 'payer_id', rows: null },
    ]);

    await postgres.query(
      `DELETE FROM hotel.nights WHERE ctid IN (SELECT ctid FROM hotel.nights LIMIT 5)`,
    );

    expect(await getNights()).toMatchObject([
      { rows: rows(EXACT_COUNT_LIMIT) },
      { rows: null },
    ]);

    // Nothing to count
    await getJson('tables');

    expect(await getJson('tables/hotel.rooms/references/1')).toMatchObject([
      { column: 'room_id', value: '1', rows: null },
    ]);

    await postgres.query('DROP TABLE hotel.nights');
  });
});

describe('pages of a table with foreign keys', () => {
  beforeAll(async () => {
    await postgres.query(sql`
      CREATE SCHEMA pages;
      CREATE TABLE pages.people (id integer PRIMARY KEY, name text);
      CREATE TABLE pages.tasks (
        id integer PRIMARY KEY,
        owner_id integer REFERENCES pages.people (id),
        helper_id integer REFERENCES pages.people (id),
        rank integer,
        -- The same name as the joined name of the owner
        owner__name text
      );
      INSERT INTO pages.people
        SELECT i, 'Person ' || lpad(i::text, 2, '0') FROM generate_series(1, 20) i;
      -- rank goes the other way than id, and every fifth task has no owner
      INSERT INTO pages.tasks
        SELECT i, CASE WHEN i % 5 > 0 THEN 1 + i % 20 END, 1 + (i * 7) % 20,
          1000 - i, 'own ' || (i % 3)
        FROM generate_series(1, 200) i;
      ANALYZE pages.people, pages.tasks;
    `);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await postgres.query('DROP SCHEMA IF EXISTS pages CASCADE');
  });

  const getRows = async (query: string) => {
    const client = await createTestClient(createAdminApp());
    const response = await client.get(`/admin/api/tables/pages.tasks?${query}`);

    expect(response.status).toEqual(200);

    return response.jsonData as Record<string, unknown>[];
  };

  const getIds = async (query: string) =>
    (await getRows(query)).map((row) => row.id);

  test('the rows are in order, each with the rows it points to', async () => {
    const rows = await getRows('order=rank&limit=3&page=2');

    expect(rows).toEqual([
      expect.objectContaining({
        id: 197,
        owner_id: 18,
        owner__id: 18,
        helper_id: 20,
        helper__name: 'Person 20',
      }),
      expect.objectContaining({ id: 196, owner__id: 17, helper__id: 13 }),
      expect.objectContaining({
        id: 195,
        owner_id: null,
        owner__id: null,
        helper__id: 6,
      }),
    ]);

    expect(await getIds('limit=3&page=3')).toEqual([7, 8, 9]);
    expect(await getIds('limit=150&page=2')).toHaveLength(50);
    expect(await getIds('limit=150&page=3')).toEqual([]);
  });

  test('filters and the search come before the page', async () => {
    expect(
      await getIds('filter=owner_id:is:3&order=-id&limit=2&page=2'),
    ).toEqual([142, 122]);
    expect(
      await getIds('search=own 1&filter=id:lt:20&order=-rank&limit=3&page=2'),
    ).toEqual([10, 13, 16]);
  });

  test('can be sorted by a column of a row it points to', async () => {
    expect(await getIds('order=-helper__name&order=id&limit=2')).toEqual([
      17, 37,
    ]);
    expect(
      await getIds('order=rank&order=helper__name&limit=2&page=2'),
    ).toEqual([198, 197]);
  });

  test('can be sorted by columns of two rows it points to', async () => {
    const rows = await getRows(
      'order=-owner__id&order=helper__name&filter=id:lt:60&limit=4&page=3',
    );

    // Tasks without an owner come first, by the name of the helper
    expect(rows.map((row) => [row.id, row.owner__id, row.helper__id])).toEqual([
      [5, null, 16],
      [25, null, 16],
      [45, null, 16],
      [19, 20, 14],
    ]);
  });

  test.each(['helper_id', '-helper_id', 'helper__name'])(
    'each row is on one page when many have the same value: %s',
    async (order) => {
      const pages = await Promise.all(
        Array.from({ length: 10 }, (_, index) =>
          getRows(`order=${order}&limit=20&page=${index + 1}`),
        ),
      );
      const rows = pages.flat() as { [column: string]: unknown; id: number }[];

      expect(new Set(rows.map((row) => row.id)).size).toEqual(200);

      // By primary key when the value is the same
      const column = order.replace('-', '');

      for (const value of new Set(rows.map((row) => row[column]))) {
        const ids = rows
          .filter((row) => row[column] === value)
          .map((row) => row.id);

        expect(ids).toEqual([...ids].sort((a, b) => a - b));
      }
    },
  );

  test('a column of the table wins over a joined one with the same name', async () => {
    expect(await getIds('order=owner__name&order=id&limit=3')).toEqual([
      3, 6, 9,
    ]);
  });

  // 10 is the rows of the page, and 200 all rows of the table.
  test.each([
    { query: 'order=rank', joined: [10, 10] },
    { query: 'page=3', joined: [10, 10] },
    { query: 'search=own&order=-rank', joined: [10, 10] },
    { query: 'order=owner__name', joined: [10, 10] },
    { query: 'order=helper__name', joined: [10, 10, 200] },
    { query: 'order=rank&order=-helper__name', joined: [10, 10, 200] },
    { query: 'order=helper__name&order=helper__id', joined: [10, 10, 200] },
    { query: 'order=owner__id&order=helper__id', joined: [10, 10, 200, 200] },
  ])(
    'joins all rows only with the tables in the sort: $query',
    async ({ query, joined }) => {
      const all = vi.spyOn(postgres, 'all');
      await getRows(`limit=10&${query}`);

      const statement = all.mock.calls.at(-1)![0] as SqlStatement;
      const [{ 'QUERY PLAN': plans }] = await postgres.all<{
        'QUERY PLAN': { Plan: PlanNode }[];
      }>(sql`EXPLAIN (ANALYZE, FORMAT JSON) ${statement}`);
      const rows = findJoins(plans[0].Plan).map((join) => join['Actual Rows']);

      expect(rows.sort((a, b) => a - b)).toEqual(joined);
    },
  );
});

describe('filters of the row list', () => {
  beforeAll(async () => {
    await postgres.query(sql`
      CREATE SCHEMA shop;
      CREATE TYPE shop.size AS ENUM ('s', 'm', 'l');
      CREATE TYPE shop.odd AS ENUM ('', 'x');
      CREATE TABLE shop.customers (id bigint PRIMARY KEY, email text);
      CREATE TABLE shop.orders (
        id integer PRIMARY KEY,
        customer_id integer REFERENCES shop.customers (id),
        status text NOT NULL CHECK (status IN ('open', 'cancelled')),
        size shop.size,
        odd shop.odd,
        note text,
        price numeric,
        weight double precision,
        paid boolean,
        day date,
        created_at timestamptz,
        details json,
        tags text[],
        place point,
        "a:b" text
      );
      INSERT INTO shop.customers VALUES (1, 'ann@example.com'), (2, 'bob@example.com');
      INSERT INTO shop.orders VALUES
        (1, 1, 'open', 's', '', '100% wool', 10, 0.5, true, '2026-07-01',
          '2026-06-30 22:00:00Z', '{"color": "red"}', '{new,sale}', '(1,2)', 'x'),
        (2, 1, 'cancelled', 'm', 'x', '100 wool', 20.5, 1.5, false, '2026-07-31',
          '2026-07-31 21:59:59.5Z', '{"color": "blue"}', '{old}', '(3,4)', 'y:is:z'),
        (3, 2, 'cancelled', NULL, NULL, '', NULL, NULL, NULL, NULL,
          NULL, NULL, NULL, NULL, NULL);
    `);
  });

  afterAll(async () => {
    await postgres.query('DROP SCHEMA IF EXISTS shop CASCADE');
  });

  const get = async (endpoint: string, filters: string[], search?: string) => {
    const client = await createTestClient(createAdminApp());
    const query = new URLSearchParams(filters.map((f) => ['filter', f]));

    if (search !== undefined) {
      query.append('search', search);
    }
    return client.get(`/admin/api/${endpoint}/shop.orders?${query}`);
  };

  /** The ids of the rows. Their count must be the same. */
  const list = async (filters: string[], search?: string) => {
    const rows = await get('tables', filters, search);
    const count = await get('counts', filters, search);

    expect(rows.status).toEqual(200);

    const ids = (rows.jsonData as any).map((row: { id: number }) => row.id);

    expect(count.jsonData).toEqual({ count: ids.length, isLimited: false });

    return ids;
  };

  test.each([
    ['customer_id:is:1', [1, 2]],
    ['customer_id:not:1', [3]],
    ['status:is:cancelled', [2, 3]],
    ['size:is:m', [2]],
    // Also NULL
    ['size:not:m', [1, 3]],
    ['odd:is:', [1]],
    ['odd:is:not-in-the-enum', []],
    ['note:is:', [3]],
    ['note:contains:100', [1, 2]],
    ['note:contains:0%', [1]],
    ['note:contains:WOOL', [1, 2]],
    ['price:is:20.50', [2]],
    ['price:lt:20.5', [1]],
    ['price:lte:20.5', [1, 2]],
    ['price:gt:10', [2]],
    ['price:gte:10', [1, 2]],
    ['weight:gt:0.5', [2]],
    ['paid:is:true', [1]],
    ['paid:not:true', [2, 3]],
    ['day:gte:2026-07-31', [2]],
    ['day:lt:2026-07-31', [1]],
    ['created_at:gte:2026-07-01T00:00:00+02:00', [1, 2]],
    ['created_at:lt:2026-07-31T21:59:59Z', [1]],
    ['details:contains:blue', [2]],
    ['tags:contains:sale', [1]],
    // `point` has no `=`
    ['place:is:(1,2)', [1]],
    ['place:not:(1,2)', [2, 3]],
    ['details:null', [3]],
    ['details:not-null', [1, 2]],
    ['a:b:is:y:is:z', [2]],
  ])('%s', async (filter, ids) => {
    expect(await list([filter])).toEqual(ids);
  });

  test('a row must match all filters and the search', async () => {
    expect(await list(['status:is:cancelled', 'customer_id:is:1'])).toEqual([
      2,
    ]);
    expect(await list(['price:gte:10', 'price:lt:20'])).toEqual([1]);
    expect(await list(['customer_id:is:1'], '% wool')).toEqual([1]);
    expect(await list([], 'cancelled')).toEqual([2, 3]);
    // Too short to search for
    expect(await list([], 'ca')).toEqual([1, 2, 3]);
    expect(await list([])).toEqual([1, 2, 3]);
  });

  test.each([
    ['status', 'Invalid filter status.'],
    ['status:is', 'Invalid filter status:is.'],
    ['size:null:m', 'Invalid filter size:null:m.'],
    ['nope:is:1', 'Invalid filter column nope.'],
    ['toString:is:1', 'Invalid filter column toString.'],
    ['customer__email:is:a', 'Invalid filter column customer__email.'],
    ['details:is:{}', 'Must be one of: contains, null, not-null'],
    ['status:lt:open', 'Must be one of: is, not, null, not-null'],
    ['id:is:abc', 'invalid input syntax for type integer: "abc"'],
    ['id:is:', 'invalid input syntax for type integer: ""'],
    ['id:is:3000000000', 'out of range for type integer'],
    ['size:is:xl', 'invalid input value for enum'],
    ['day:lt:soon', 'invalid input syntax for type date'],
    ['day:lt:2026-02-30', 'out of range'],
    ['created_at:lt:2026-01-01 00:00 Nowhere/Land', 'not recognized'],
    ['note:is:\0', 'invalid byte sequence'],
  ])('%s gives 400 and says why', async (filter, reason) => {
    for (const endpoint of ['tables', 'counts']) {
      await expect(get(endpoint, [filter])).resolves.toMatchResponse(
        400,
        expect.objectContaining({ reason: expect.stringContaining(reason) }),
      );
    }
  });

  test('another error of the database is not a 400', async () => {
    await postgres.query('ALTER TABLE shop.orders RENAME TO moved');

    try {
      await expect(get('counts', ['id:is:1'])).resolves.toMatchResponse(500);
    } finally {
      await postgres.query('ALTER TABLE shop.moved RENAME TO orders');
    }
  });
});

test('a save returns the full row and compares only the times sent', async () => {
  const client = await createTestClient(createAdminApp());
  const page = await client.get('/admin').then((r) => r.text());
  const headers = {
    'X-CSRF-Token': page.match(/name="csrf-token" content="(\w+)"/)![1],
  };

  await postgres.query(sql`
    CREATE TABLE catalogs (
      id int PRIMARY KEY, title text, products jsonb,
      updated_at date, modified_time date
    );
    INSERT INTO catalogs VALUES (1, 'Old', '[{"sku":42}]', NULL, '2020-01-01');
  `);

  try {
    const put = (id: number) =>
      client.put(`/admin/api/tables/catalogs/${id}`, {
        headers,
        body: JSON.stringify({ title: 'New', modified_time: '2021-02-03' }),
      });

    const get = vi.spyOn(postgres, 'get');

    await expect(put(1)).resolves.toMatchResponse(200, {
      id: 1,
      title: 'New',
      products: [{ sku: 42 }],
      updated_at: expect.any(String),
      modified_time: '2021-02-03',
    });
    expect(get).toHaveNthResolvedWith(1, { modified_time: '2020-01-01' });
    await expect(put(2)).resolves.toMatchResponse(404);
  } finally {
    await postgres.query('DROP TABLE catalogs');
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

    const kept = await put({ value: 3, updated_at: changed });

    expect(new Date(kept).toISOString()).toEqual(changed);

    const get = vi.spyOn(postgres, 'get');
    const missing = await put({ value: 4 });

    expect(get.mock.calls[0][0]).toMatchObject({
      text: expect.stringMatching(/SELECT 1\s+FROM .*FOR UPDATE/s),
    });
    expect(new Date(missing).getTime()).toBeGreaterThan(
      new Date(changed).getTime(),
    );
  } finally {
    await postgres.query("DELETE FROM settings WHERE key = 'timestamps'");
  }
});

describe('values in the time zone Europe/Oslo', () => {
  beforeAll(async () => {
    // pg reads a date as midnight in this zone, so it is the day before in UTC.
    vi.stubEnv('TZ', 'Europe/Oslo');
    await postgres.query(sql`
      CREATE SCHEMA stays;
      CREATE TABLE stays.guests (
        id integer PRIMARY KEY,
        born date
      );
      CREATE TABLE stays.countries (code char(3) PRIMARY KEY);
      CREATE TABLE stays.places (
        id integer PRIMARY KEY,
        name text,
        country char(3) REFERENCES stays.countries (code),
        updated_at date
      );
      INSERT INTO stays.countries VALUES ('no');
      INSERT INTO stays.places VALUES (1, 'Oslo', 'no', '2027-01-01');
      CREATE TABLE stays.bookings (
        id integer PRIMARY KEY,
        guest_id integer REFERENCES stays.guests (id),
        check_in date,
        days date[],
        local_time timestamp,
        instant timestamptz,
        data jsonb,
        raw json,
        list jsonb[],
        length interval,
        file bytea,
        ratio double precision,
        nights integer,
        paid boolean
      );
      INSERT INTO stays.guests VALUES (1, '1990-02-01'), (2, '1980-02-01');
      INSERT INTO stays.bookings VALUES (
        1, 1, '2027-01-01', '{2027-01-01,NULL}', '2027-01-01 00:00',
        '2027-01-01 00:00:00.123456+00', '{"b": 12345678901234567890}',
        '{"a":1,  "a":2}', ARRAY['{"a": [1]}']::jsonb[], '1 day 02:00',
        '\\x00ff', 0.1, 3, false
      );
      INSERT INTO stays.bookings (id, guest_id, check_in, instant)
        VALUES (2, 2, 'infinity', '-infinity');
    `);
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await postgres.query('DROP SCHEMA IF EXISTS stays CASCADE');
  });

  const getJson = async (url: string) => {
    const client = await createTestClient(createAdminApp());
    const response = await client.get(`/admin/api/tables/${url}`);

    expect(response.status).toEqual(200);

    return response.jsonData as any;
  };

  test('dates are ISO text as they are stored, in every response with rows', async () => {
    const [first, second] = await getJson('stays.bookings');

    expect(first).toMatchObject({
      check_in: '2027-01-01',
      days: ['2027-01-01', null],
      local_time: '2027-01-01T00:00:00',
      guest__born: '1990-02-01',
      data: { b: expect.any(Number) },
      nights: 3,
      paid: false,
    });
    expect(new Date(first.instant).toISOString()).toEqual(
      '2027-01-01T00:00:00.123Z',
    );
    expect(first.instant).toContain('.123456');
    expect(second).toMatchObject({
      check_in: 'infinity',
      instant: '-infinity',
      local_time: null,
    });

    expect(await getJson('stays.bookings/1')).toMatchObject({
      check_in: '2027-01-01',
      data: { b: expect.any(Number) },
    });
    expect(await getJson('stays.guests/suggestions/born?columns=id')).toEqual([
      { id: 2, born: '1980-02-01' },
      { id: 1, born: '1990-02-01' },
    ]);
  });

  test('rows can be ordered by a date, also of a related table', async () => {
    const ids = async (order: string) =>
      (await getJson(`stays.bookings?order=${order}`)).map(
        (row: { id: number }) => row.id,
      );

    expect(await ids('check_in')).toEqual([1, 2]);
    expect(await ids('-check_in')).toEqual([2, 1]);
    expect(await ids('guest__born')).toEqual([2, 1]);
    expect(await ids('-guest__born')).toEqual([1, 2]);
  });

  test('?values=form gives values that Postgres reads back as they were', async () => {
    const row = await getJson('stays.bookings/1?values=form');

    expect(row).toEqual({
      id: 1,
      guest_id: 1,
      check_in: '2027-01-01',
      days: ['2027-01-01', null],
      local_time: '2027-01-01T00:00:00',
      instant: expect.stringContaining('.123456'),
      data: '{\n    "b": 12345678901234567890\n}',
      raw: '{"a":1,  "a":2}',
      list: ['{"a": [1]}'],
      length: '1 day 02:00:00',
      file: '\\x00ff',
      ratio: '0.1',
      nights: 3,
      paid: false,
    });

    const client = await createTestClient(createAdminApp());
    const page = await client.get('/admin').then((r) => r.text());
    const headers = {
      'X-CSRF-Token': page.match(/name="csrf-token" content="(\w+)"/)![1],
    };
    const asText = () =>
      postgres.get(sql`SELECT b::text FROM stays.bookings b WHERE id = 1`);
    const original = await asText();

    await expect(
      client.put('/admin/api/tables/stays.bookings/1', {
        headers,
        body: JSON.stringify(row),
      }),
    ).resolves.toMatchResponse(
      200,
      expect.objectContaining({ check_in: '2027-01-01' }),
    );
    expect(await asText()).toEqual(original);

    await expect(
      client.post('/admin/api/tables/stays.bookings', {
        headers,
        body: JSON.stringify({ ...row, id: 3 }),
      }),
    ).resolves.toMatchResponse(
      200,
      expect.objectContaining({ id: 3, check_in: '2027-01-01' }),
    );

    await client.delete('/admin/api/tables/stays.bookings/3', { headers });
  });

  test('a foreign key in the form is the same as in its options', async () => {
    const [option] = await getJson('stays.countries/suggestions/code');
    const row = await getJson('stays.places/1?values=form');

    expect(row.country).toEqual(option.code);
  });

  test('updated_at of type date is set to now, unless the user changed it', async () => {
    const client = await createTestClient(createAdminApp());
    const page = await client.get('/admin').then((r) => r.text());
    const headers = {
      'X-CSRF-Token': page.match(/name="csrf-token" content="(\w+)"/)![1],
    };
    const put = async (body: Record<string, unknown>) => {
      const response = await client.put('/admin/api/tables/stays.places/1', {
        headers,
        body: JSON.stringify(body),
      });

      expect(response.status).toEqual(200);

      return response.jsonData!.updated_at as string;
    };

    expect(await put({ name: 'a', updated_at: '2026-01-02' })).toEqual(
      '2026-01-02',
    );
    expect(await put({ name: 'b', updated_at: '2026-01-02' })).not.toEqual(
      '2026-01-02',
    );
  });

  test('?values= takes only form', async () => {
    const client = await createTestClient(createAdminApp());

    await expect(
      client.get('/admin/api/tables/stays.bookings/1?values=other'),
    ).resolves.toMatchResponse(400);
  });
});
