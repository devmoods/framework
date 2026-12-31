import { createRequire } from 'node:module';

import type * as sqlFormatter from 'sql-formatter';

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

test('an invalid escape keeps the old SQL text on both sides of ten parts', () => {
  // JavaScript passes undefined for the part with the invalid escape.
  const part = sql`\xZZ${1}`;

  expect(part.text).toBe('undefined$1');
  expect(joinStatements([part, part, part, part], ', ').text).toBe(
    '$1, $2, $3, $4',
  );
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

test('a bulk insert keeps numbering parameters across the placeholder cache limit', () => {
  const rows = Array.from({ length: 4097 }, (_, i) => ({ a: i, b: i + 1 }));
  const insert = sql`INSERT INTO items ${sql.spreadInsert(rows)}`;

  expect(insert.text.endsWith('($8191, $8192), ($8193, $8194)')).toBe(true);

  insert.append(sql` RETURNING ${'ok'}`);

  expect(insert.text.endsWith('($8193, $8194) RETURNING $8195')).toBe(true);
  expect(insert.values.slice(-3)).toEqual([4096, 4097, 'ok']);
});

test('building the text of a bulk insert skips joining an array of SQL parts', () => {
  const rows = Array.from({ length: 100 }, (_, id) => ({ id }));
  const insert = sql`INSERT INTO items ${sql.spreadInsert(rows)}`;

  using join = vi.spyOn(Array.prototype, 'join');
  void insert.text;
  const joins = join.mock.calls.filter(([separator]) => separator === '');

  expect(joins).toHaveLength(0);
});

test('formatSql returns the statement as it is when it can not be parsed', () => {
  expect(formatSql('SELECT (1')).toEqual('SELECT (1');
  expect(formatSql(sql`SELECT ${1})`)).toEqual('SELECT $1)');
});

test('formatSql follows the text when a statement changes', () => {
  const statement = sql`select id from users where id = ${11}`;
  const formatted = 'SELECT\n  id\nFROM\n  users\nWHERE\n  id = $1';

  expect(formatSql(statement)).toBe(formatted);
  expect(formatSql(statement.text)).toBe(formatted);

  statement.append(sql` and name = ${'Ann'}`);

  expect(formatSql(statement)).toBe(`${formatted}\n  AND name = $2`);
});

function spyOnFormat() {
  // Use the same CommonJS export as formatSql().
  const formatter: typeof sqlFormatter = createRequire(import.meta.url)(
    'sql-formatter',
  );
  return vi.spyOn(formatter, 'format');
}

test('formatSql tries again after a formatter error', () => {
  using format = spyOnFormat();
  format.mockImplementationOnce(() => {
    throw new Error('formatter failed');
  });

  expect(formatSql('select 1 as retry')).toBe('select 1 as retry');
  expect(formatSql('select 1 as retry')).toBe('SELECT\n  1 AS retry');
});

test('formatSql reuses the text across values and keeps 32 distinct queries', () => {
  using format = spyOnFormat();
  const query = (id: number) => sql`select name from users where id = ${id}`;

  formatSql(query(1));

  for (let i = 0; i < 31; i++) {
    formatSql(`select ${i} as n`);
  }

  formatSql(query(2));
  formatSql(query(3).text);

  expect(format).toHaveBeenCalledTimes(32);

  formatSql('select 31 as n');
  formatSql(query(4));

  expect(format).toHaveBeenCalledTimes(34);
});

test.each([
  ['keeps an empty query', '', 1],
  ['keeps a query of 4096 code units', 'select 2'.padEnd(4096), 1],
  ['skips caching a query of 4097 code units', 'select 1'.padEnd(4097), 2],
  [
    'skips caching a result over 4096 code units',
    `select ${'n,'.repeat(1000)}n`,
    2,
  ],
] as const)('formatSql %s', (_, query, calls) => {
  using format = spyOnFormat();

  formatSql(query);
  formatSql(query);

  expect(format).toHaveBeenCalledTimes(calls);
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
