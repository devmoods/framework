import { escapePostgresIdentifier } from '../postgres.js';
import { formatSql, joinStatements, sql } from '../sql.js';

test('SqlStatement', () => {
  expect(sql`SELECT * FROM ${sql.identifier('users')}`.text).toEqual(
    'SELECT * FROM "users"',
  );

  expect(
    sql`SELECT ${sql.identifier('name')} FROM ${sql.identifier('users')} WHERE "id" = ${1}`
      .text,
  ).toEqual('SELECT "name" FROM "users" WHERE "id" = $1');
});

test('SqlStatement parameterizes null values', () => {
  const statement = sql`SELECT ${null}::text AS value, ${'next'}::text AS next`;

  expect(statement.text).toEqual('SELECT $1::text AS value, $2::text AS next');
  expect(statement.values).toEqual([null, 'next']);
});

test('SqlStatement does not mistake JSON values for raw SQL', () => {
  const value = { raw: true, name: "'); DROP TABLE users; --" };
  const statement = sql`SELECT ${value}::jsonb`;

  expect(statement.text).toEqual('SELECT $1::jsonb');
  expect(statement.values).toEqual([value]);
});

test('sql.spreadUpdate', () => {
  expect(() => sql`UPDATE users SET ${sql.spreadUpdate({})}`.text).toThrow(
    'Invalid SQL, no values to update',
  );

  expect(() => sql`UPDATE users SET ${sql.spreadUpdate([])}`.text).toThrow(
    'Invalid SQL, no values to update',
  );

  expect(
    sql`UPDATE users SET ${sql.spreadUpdate({ name: 'hanse', bio: '', age: null, extra: undefined })} WHERE id = 1`
      .text,
  ).toEqual(
    'UPDATE users SET "name" = $1, "bio" = $2, "age" = NULL WHERE id = 1',
  );
});

test('sql.spreadInsert', () => {
  expect(() => sql`INSERT INTO users ${sql.spreadInsert({})}`.text).toThrow(
    'Invalid SQL, no values to insert',
  );

  expect(() => sql`INSERT INTO users ${sql.spreadInsert([])}`.text).toThrow(
    'Invalid SQL, no values to insert',
  );

  expect(
    () => sql`INSERT INTO users ${sql.spreadInsert([{}, {}])}`.text,
  ).toThrow('Invalid SQL, no values to insert');

  expect(
    sql`INSERT INTO users ${sql.spreadInsert({ name: undefined })}`.text,
  ).toEqual('INSERT INTO users ("name") VALUES (DEFAULT)');

  // The columns are the keys of all the rows, and a missing key is DEFAULT
  const differentKeys = sql`INSERT INTO users ${sql.spreadInsert([
    { name: 'hanse' },
    { name: 'john', age: 10 },
    {},
    { bio: null, age: 20 },
  ])}`;

  expect(differentKeys.text).toEqual(
    'INSERT INTO users ("name", "age", "bio") VALUES ($1, DEFAULT, DEFAULT), ($2, $3, DEFAULT), (DEFAULT, DEFAULT, DEFAULT), (DEFAULT, $4, NULL)',
  );
  expect(differentKeys.values).toEqual(['hanse', 'john', 10, 20]);

  expect(
    sql`INSERT INTO users ${sql.spreadInsert({ name: 'hanse' })}`.text,
  ).toEqual('INSERT INTO users ("name") VALUES ($1)');

  expect(
    sql`INSERT INTO users ${sql.spreadInsert([
      { name: 'hanse', age: 10 },
      { name: 'john', age: undefined },
    ])}`.text,
  ).toEqual('INSERT INTO users ("name", "age") VALUES ($1, $2), ($3, DEFAULT)');

  const reorderedRows = sql`INSERT INTO users ${sql.spreadInsert([
    { name: 'hanse', age: 10 },
    { age: 20, name: 'john' },
  ])}`;

  expect(reorderedRows.text).toEqual(
    'INSERT INTO users ("name", "age") VALUES ($1, $2), ($3, $4)',
  );
  expect(reorderedRows.values).toEqual(['hanse', 10, 'john', 20]);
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
          // oxlint-disable-next-line devmoods/sql-raw-literal -- 'ASC' or 'DESC'
          (o) => sql`${sql.identifier(o.column)} ${sql.raw(o.direction)}`,
        ),
        ', ',
      ),
    );
  }

  statement.append(sql` LIMIT ${limit}`);
  statement.append(sql` OFFSET 10`);

  expect(formatSql(statement.text)).toMatchInlineSnapshot(`
    "SELECT
      *
    FROM
      "users"
    WHERE
      "name"::text ILIKE $1
      OR "bio"::text ILIKE $2
    ORDER BY
      "id" DESC,
      "name" ASC
    LIMIT
      $3
    OFFSET
      10"
  `);

  expect(statement.values).toEqual(['%foo%', '%foo%', 10]);
});

test('sql with INTERVAL', async () => {
  const statement = sql`
    SELECT * FROM events
    WHERE timestamp > NOW() - INTERVAL ${sql.literal(`${10} days`)}
  `;

  expect(formatSql(statement)).toMatchInlineSnapshot(`
    "SELECT
      *
    FROM
      events
    WHERE
      timestamp > NOW() - INTERVAL '10 days'"
  `);
});

test('formatSql', () => {
  const value = sql`
    SELECT * FROM posts
    LEFT JOIN users ON posts.user_id = users.id
    WHERE published_at > NOW() - INTERVAL '1 day'
  `;

  expect(formatSql(value)).toEqual(formatSql(value.text));
  expect(formatSql(value)).toMatchInlineSnapshot(`
    "SELECT
      *
    FROM
      posts
      LEFT JOIN users ON posts.user_id = users.id
    WHERE
      published_at > NOW() - INTERVAL '1 day'"
  `);
});

test('sql.literal(null)', () => {
  expect(
    sql`SELECT * FROM users WHERE name IS ${sql.literal(null)}`.text,
  ).toEqual('SELECT * FROM users WHERE name IS NULL');
});

test('sql.raw("NULL")', () => {
  expect(
    sql`SELECT * FROM users WHERE name IS ${sql.raw('NULL')}`.text,
  ).toEqual('SELECT * FROM users WHERE name IS NULL');
});

test('joinStatements', () => {
  expect(joinStatements([], ',').text).toEqual('');

  const statements = [sql`a = ${1}`, sql`b = ${2}`];
  const joined = joinStatements(statements, ' AND ');

  expect(joined.text).toEqual('a = $1 AND b = $2');
  expect(joined.values).toEqual([1, 2]);
});

test('joinStatements never returns one of the statements it was given', () => {
  const statement = sql`a = ${1}`;
  const joined = joinStatements([statement], ' AND ');

  joined.append(sql` OR b = ${2}`);

  expect(joined.text).toEqual('a = $1 OR b = $2');
  expect(statement.text).toEqual('a = $1');
  expect(statement.values).toEqual([1]);
});

test('sql.spreadInsert handles as many rows as postgres has parameters for', () => {
  // Postgres allows 65535 parameters in a statement
  const rows = Array.from({ length: 30_000 }, (_, i) => ({ a: i, b: `${i}` }));
  const statement = sql`INSERT INTO items ${sql.spreadInsert(rows)} RETURNING *`;

  expect(statement.values.length).toEqual(60_000);
  expect(statement.values.slice(-2)).toEqual([29_999, '29999']);
  expect(
    statement.text.startsWith(
      'INSERT INTO items ("a", "b") VALUES ($1, $2), ($3, $4)',
    ),
  ).toEqual(true);
  expect(statement.text.endsWith(', ($59999, $60000) RETURNING *')).toEqual(
    true,
  );

  // Appending a long statement must work as well
  expect(sql`WITH new_items AS (`.append(statement).values.length).toEqual(
    60_000,
  );
});

test('formatSql returns the statement as it is when it can not be parsed', () => {
  expect(formatSql('SELECT (1')).toEqual('SELECT (1');
  expect(formatSql(sql`SELECT ${1})`)).toEqual('SELECT $1)');
});

test('SqlStatement rejects interpolated undefined values', () => {
  expect(() => sql`SELECT * FROM users WHERE id = ${undefined}`).toThrow(
    TypeError,
  );
  expect(() => sql`SELECT ${1}, ${undefined}`).toThrow(
    /Cannot interpolate undefined/,
  );
});

test('SqlStatement.append handles appending a statement to itself', () => {
  const statement = sql`SELECT ${1} `;
  statement.append(statement);

  expect(statement.text).toEqual('SELECT $1 SELECT $2 ');
  expect(statement.values).toEqual([1, 1]);
});

test('sql.spreadInsert ignores inherited prototype properties on rows', () => {
  const withInherited = Object.assign(Object.create({ inherited: 'skip' }), {
    name: 'b',
  });
  const statement = sql`INSERT INTO items ${sql.spreadInsert([
    { name: 'a', constructor: 'custom' },
    withInherited,
  ])}`;

  expect(statement.text).toEqual(
    'INSERT INTO items ("name", "constructor") VALUES ($1, $2), ($3, DEFAULT)',
  );
  expect(statement.values).toEqual(['a', 'custom', 'b']);
});

test('sql.spreadUpdate and sql.spreadInsert support raw SQL and nested statements', () => {
  const update = sql`UPDATE items SET ${sql.spreadUpdate({
    updated_at: sql.raw('NOW()'),
    name: sql`lower(${'Alice'})`,
    count: 2,
  })}`;

  expect(update.text).toEqual(
    'UPDATE items SET "updated_at" = NOW(), "name" = lower($1), "count" = $2',
  );
  expect(update.values).toEqual(['Alice', 2]);

  const insert = sql`INSERT INTO items ${sql.spreadInsert([
    { updated_at: sql.raw('NOW()'), name: sql`lower(${'Alice'})`, count: 1 },
    { updated_at: undefined, name: null, count: 2 },
  ])}`;

  expect(insert.text).toEqual(
    'INSERT INTO items ("updated_at", "name", "count") VALUES (NOW(), lower($1), $2), (DEFAULT, NULL, $3)',
  );
  expect(insert.values).toEqual(['Alice', 1, 2]);
});
