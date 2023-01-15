import { createPostgres, sql } from '../postgres.js';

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

test('postgres create post', async () => {
  await postgres.query('DROP TABLE IF EXISTS posts');
  await postgres.query(
    'CREATE TABLE posts (id serial primary key, title varchar(255))'
  );

  await postgres.insert(
    sql`INSERT INTO posts (title) VALUES ('Hello World 1'), ('Hello World 2')`
  );
  let posts = await postgres.all(sql`SELECT * FROM posts`);
  expect(posts.length).toEqual(2);

  await postgres.first('DELETE FROM posts');
  posts = await postgres.all(sql`SELECT * FROM posts`);
  expect(posts.length).toEqual(0);
});
