import { IntegrityError, createPostgres } from '../postgres.js';
import { sql } from '../sql.js';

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
