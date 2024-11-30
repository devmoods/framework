import {
  IntegrityError,
  createPostgres,
  escapePostgresIdentifier,
  formatSql,
  joinStatements,
  sql,
} from '../postgres.js';

let postgres: ReturnType<typeof createPostgres>;
beforeAll(() => {
  postgres = createPostgres();
});

afterAll(async () => {
  await postgres.end();
});

test('postgres select 1', async () => {
  const result = await postgres.query<{ n: number }>('SELECT 1 AS n');
  expect(result.rows[0].n).toEqual(1);
});

test('postgres select 1::text', async () => {
  const result = await postgres.query<{ n: string }>('SELECT 1::text AS n');
  expect(result.rows[0].n).toEqual('1');
});

test('postgres.query', async () => {
  await postgres.query('DROP TABLE IF EXISTS posts');
  await postgres.query(
    'CREATE TABLE posts (id serial primary key, title varchar(255))',
  );

  const result = await postgres.query(
    sql`INSERT INTO posts (title) VALUES ('Hello World 1'), ('Hello World 2') RETURNING *`,
  );

  expect(result.rowCount).toEqual(2);
  expect(result.rows).toMatchInlineSnapshot(`
    [
      {
        "id": 1,
        "title": "Hello World 1",
      },
      {
        "id": 2,
        "title": "Hello World 2",
      },
    ]
  `);
});

test('postgres.transaction', async () => {
  await postgres.query('DROP TABLE IF EXISTS posts');
  await postgres.query(
    'CREATE TABLE posts (id serial primary key, title varchar(255))',
  );

  await expect(
    postgres.transaction(async (tx) => {
      await tx.insert(sql`INSERT INTO posts (title) VALUES ('Hello World')`);
      throw new Error('should rollback');
    }),
  ).rejects.toThrow('should rollback');

  const posts = await postgres.all(sql`SELECT * FROM posts`);
  expect(posts.length).toEqual(0);
});

test('postgres.get', async () => {
  await postgres.query('DROP TABLE IF EXISTS posts');
  await postgres.query(
    'CREATE TABLE posts (id serial primary key, title varchar(255))',
  );

  const get = () => postgres.get(sql`SELECT * FROM posts WHERE title = 'ABC'`);

  await expect(get()).rejects.toThrow('Row matching query not found');

  await postgres.insert(sql`INSERT INTO posts (title) VALUES ('ABC')`);

  await expect(get()).resolves.toEqual({
    id: 1,
    title: 'ABC',
  });

  await postgres.insert(sql`INSERT INTO posts (title) VALUES ('ABC')`);

  await expect(get()).rejects.toThrow(
    'Call to postgres.get() returned 2 rows. Expected 1',
  );
});

test('postgres.first', async () => {
  await postgres.query('DROP TABLE IF EXISTS posts');
  await postgres.query(
    'CREATE TABLE posts (id serial primary key, title varchar(255))',
  );

  await postgres.insert(
    sql`INSERT INTO posts ${sql.spreadInsert([
      { title: 'ABC' },
      { title: 'ABC' },
      { title: null },
    ])}`,
  );

  const result = await postgres.first<{ id: number; title: string }>(
    sql`SELECT * FROM posts WHERE title = 'ABC' ORDER BY id DESC`,
  );

  expect(result).toEqual({
    id: 2,
    title: 'ABC',
  });
});

test('postgres.all', async () => {
  await postgres.query('DROP TABLE IF EXISTS posts');
  await postgres.query(
    sql`CREATE TABLE posts (id serial primary key, title varchar(255))`,
  );

  await postgres.insert(sql`INSERT INTO posts (title) VALUES ('ABC'), ('ABC')`);

  const result = await postgres.all<{ id: number; title: string }>(
    sql`SELECT * FROM posts WHERE title = 'ABC' ORDER BY id DESC`,
  );

  expect(result).toEqual([
    {
      id: 2,
      title: 'ABC',
    },
    {
      id: 1,
      title: 'ABC',
    },
  ]);

  expect(
    await postgres.all(sql`SELECT * FROM posts WHERE title = 'CBA'`),
  ).toEqual([]);
});

test('postgres.insert', async () => {
  await postgres.query(sql`DROP TABLE IF EXISTS posts`);
  await postgres.query(sql`
    CREATE TABLE posts (
      id serial primary key,
      title varchar(255)
    )
  `);

  const result = await postgres.insert(
    sql`INSERT INTO posts (title) VALUES ('Hello World'), ('Goodbye') RETURNING *`,
  );
  expect(result.rowCount).toEqual(2);
  expect(result.rows).toEqual([
    { id: 1, title: 'Hello World' },
    { id: 2, title: 'Goodbye' },
  ]);

  const insert = () => {
    return postgres.insert(
      sql`INSERT INTO posts (id, title) VALUES (${result.rows[0].id}, 'Hello World') RETURNING *`,
    );
  };

  await expect(insert()).rejects.toThrowError(IntegrityError);
});

test('SqlStatement', () => {
  expect(sql`SELECT * FROM ${sql.identifier('users')}`.text).toEqual(
    'SELECT * FROM "users"',
  );

  expect(
    sql`SELECT ${sql.identifier('name')} FROM ${sql.identifier('users')} WHERE "id" = ${1}`
      .text,
  ).toEqual('SELECT "name" FROM "users" WHERE "id" = $1');
});

test('spreadUpdate', () => {
  expect(
    sql`UPDATE users SET ${sql.spreadUpdate({ name: 'hanse', bio: '', age: null, extra: undefined })} WHERE id = 1`
      .text,
  ).toEqual(
    'UPDATE users SET "name" = $1, "bio" = $2, "age" = NULL WHERE id = 1',
  );
});

test('spreadInsert', () => {
  expect(
    sql`INSERT INTO users ${sql.spreadInsert({ name: 'hanse' })}`.text,
  ).toEqual('INSERT INTO users ("name") VALUES ($1)');

  expect(
    sql`INSERT INTO users ${sql.spreadInsert([
      { name: 'hanse', age: 10 },
      { name: 'john', age: undefined },
    ])}`.text,
  ).toEqual('INSERT INTO users ("name", "age") VALUES ($1, $2), ($3, NULL)');
});

test('sql', () => {
  const table = 'users';
  const orderBy = [
    { column: 'id', direction: 'DESC' },
    { column: 'name', direction: 'ASC' },
  ];
  const search = 'foo';
  const limit = 10;

  const statement = sql`SELECT * FROM `.append(escapePostgresIdentifier(table));

  statement.append(sql` WHERE `);
  statement.append(
    joinStatements(
      ['name', 'bio'].map((c) =>
        sql``
          .append(`${escapePostgresIdentifier(c)}::text`)
          .append(sql` ILIKE ${`%${search}%`}`),
      ),
      ' OR ',
    ),
  );

  if (orderBy.length > 0) {
    statement.append(sql` ORDER BY `);
    statement.append(
      joinStatements(
        orderBy.map(
          (o) => sql`${sql.identifier(o.column)} ${sql.raw(o.direction)}`,
        ),
        ', ',
      ),
    );
  }

  statement.append(sql` LIMIT ${limit}`);
  statement.append(sql` OFFSET 10`);

  expect(statement.text).toEqual(
    'SELECT * FROM "users" WHERE "name"::text ILIKE $1 OR "bio"::text ILIKE $2 ORDER BY "id" DESC, "name" ASC LIMIT $3 OFFSET 10',
  );
  expect(statement.values).toEqual(['%foo%', '%foo%', 10]);
});

test('sql with INTERVAL', async () => {
  await postgres.query(sql`DROP TABLE IF EXISTS events`);
  await postgres.query(sql`
    CREATE TABLE events (
      id serial primary key,
      title text,
      timestamp timestamp with time zone
    )
  `);

  const statement = sql`SELECT * FROM events WHERE timestamp > NOW() - INTERVAL ${sql.literal(`${10} days`)}`;

  expect(statement.text).toEqual(
    "SELECT * FROM events WHERE timestamp > NOW() - INTERVAL '10 days'",
  );

  const result = await postgres.all(statement);
  expect(result).toEqual([]);
});

test('formatSql', () => {
  expect(
    formatSql(
      sql`SELECT * FROM posts LEFT JOIN users ON posts.user_id = users.id WHERE published_at > NOW() - INTERVAL '1 day'`,
    ),
  ).toMatchInlineSnapshot(`
    "SELECT
      *
    FROM
      posts
      LEFT JOIN users ON posts.user_id = users.id
    WHERE
      published_at > NOW() - INTERVAL '1 day'"
  `);
});
