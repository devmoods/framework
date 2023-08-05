import { afterAll, beforeAll, expect, test } from 'vitest';

import { IntegrityError, createPostgres, sql } from '../postgres.js';

let postgres: ReturnType<typeof createPostgres>;
beforeAll(() => {
  process.env.PGDATABASE = 'express_extras';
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

  try {
    await postgres.transaction(async (tx) => {
      await tx.insert(sql`INSERT INTO posts (title) VALUES ('Hello World')`);
      throw new Error('should rollback');
    });
  } catch {
    //
  }

  const posts = await postgres.all(sql`SELECT * FROM posts`);
  expect(posts.length).toEqual(0);
});

test('postgres.get', async () => {
  await postgres.query('DROP TABLE IF EXISTS posts');
  await postgres.query(
    'CREATE TABLE posts (id serial primary key, title varchar(255))',
  );

  await postgres.insert(sql`INSERT INTO posts (title) VALUES ('ABC'), ('ABC')`);

  const get = () => postgres.get(`SELECT * FROM posts WHERE title = 'ABC'`);

  await expect(get()).rejects.toThrowErrorMatchingInlineSnapshot(
    `"Call to postgres.get() returned 2 rows. Expected 1."`,
  );
});

test('postgres.first', async () => {
  await postgres.query('DROP TABLE IF EXISTS posts');
  await postgres.query(
    'CREATE TABLE posts (id serial primary key, title varchar(255))',
  );

  await postgres.insert(sql`INSERT INTO posts (title) VALUES ('ABC'), ('ABC')`);

  const result = await postgres.first<{ id: number; title: string }>(
    `SELECT * FROM posts WHERE title = 'ABC' ORDER BY id DESC`,
  );

  expect(result).toEqual({
    id: 2,
    title: 'ABC',
  });
});

test('postgres.all', async () => {
  await postgres.query('DROP TABLE IF EXISTS posts');
  await postgres.query(
    'CREATE TABLE posts (id serial primary key, title varchar(255))',
  );

  await postgres.insert(sql`INSERT INTO posts (title) VALUES ('ABC'), ('ABC')`);

  const result = await postgres.all<{ id: number; title: string }>(
    `SELECT * FROM posts WHERE title = 'ABC' ORDER BY id DESC`,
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
});

test('postgres.insert', async () => {
  await postgres.query('DROP TABLE IF EXISTS posts');
  await postgres.query(
    'CREATE TABLE posts (id serial primary key, title varchar(255))',
  );

  const result = await postgres.insert(
    sql`INSERT INTO posts (title) VALUES ('Hello World'), ('Goodbye') RETURNING *`,
  );
  expect(result.rowCount).toEqual(2);
  expect(result.rows).toEqual([
    { id: 1, title: 'Hello World' },
    { id: 2, title: 'Goodbye' },
  ]);

  const insert = () =>
    postgres.insert(
      sql`INSERT INTO posts (id, title) VALUES (${result.rows[0].id}, 'Hello World') RETURNING *`,
    );

  await expect(insert()).rejects.toThrowError(IntegrityError);
});
