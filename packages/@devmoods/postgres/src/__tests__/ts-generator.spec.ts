import * as crypto from 'node:crypto';
import { promises as fs } from 'node:fs';

import * as pg from 'pg';

import { createTestPostgres } from './utils.js';

import * as postgresModule from '../postgres.js';
import { sql } from '../sql.js';
import { generateDatabaseTypes } from '../ts-generator.js';

// Node shows each deprecation once per process, so this covers the whole file.
const warnings: string[] = [];
const onWarning = (warning: Error) => warnings.push(warning.message);
process.on('warning', onWarning);

afterAll(async () => {
  await new Promise(setImmediate);
  process.off('warning', onWarning);

  expect(warnings).not.toContainEqual(
    expect.stringContaining('client.query()'),
  );
});

test('generateDatabaseTypes', async () => {
  await using handle = await createTestPostgres();
  const { postgres } = handle;

  await postgres.query('DROP TABLE IF EXISTS app_users');
  await postgres.query(
    sql`CREATE TABLE app_users (
      id bigserial primary key,
      uid uuid not null,
      name varchar(255),
      bio text,
      age numeric,
      score float not null,
      birth_date date,
      birth_time time with time zone,
      metadata_jsonb jsonb,
      metadata_json json,
      last_login_at timestamp with time zone,
      last_login_ip inet,
      last_login_user_agent text,
      extras bytea,
      favorite_number integer,
      is_superuser boolean not null default false,
      created_at timestamp with time zone not null default now(),
      updated_at timestamp with time zone not null default now()
    )`,
  );

  await using outputDir = await fs.mkdtempDisposable('generated');
  const outputPath = `${outputDir.path}/${crypto.randomBytes(8).toString('hex')}.ts`;

  await generateDatabaseTypes({
    outputPath,
    connectionString: postgres.connectionString,
  });

  expect(await fs.readFile(outputPath, 'utf-8')).toMatchSnapshot();

  await fs.unlink(outputPath);
});

test('generateDatabaseTypes empty db', async () => {
  await using handle = await createTestPostgres();
  const { postgres } = handle;

  await using outputDir = await fs.mkdtempDisposable('generated');
  const outputPath = `${outputDir.path}/${crypto.randomBytes(8).toString('hex')}.ts`;

  await generateDatabaseTypes({
    outputPath,
    connectionString: postgres.connectionString,
  });

  expect(await fs.readFile(outputPath, 'utf-8')).toMatchSnapshot();

  await fs.unlink(outputPath);
});

test('generateDatabaseTypes limits output to includeTables', async () => {
  await using handle = await createTestPostgres();
  const { postgres } = handle;

  await postgres.query('CREATE TABLE included_table (id integer not null)');
  await postgres.query('CREATE TABLE other_table (id integer not null)');

  await using outputDir = await fs.mkdtempDisposable('generated');
  const outputPath = `${outputDir.path}/${crypto.randomBytes(8).toString('hex')}.ts`;

  await generateDatabaseTypes({
    outputPath,
    connectionString: postgres.connectionString,
    includeTables: ['included_table'],
  });

  const output = await fs.readFile(outputPath, 'utf-8');

  expect(output).toContain('export interface Included_table');
  expect(output).toContain('included_table: Included_table;');
  expect(output).not.toContain('Other_table');
  expect(output).not.toContain('other_table:');
});

test('generateDatabaseTypes maps arrays, enums and unusual names', async () => {
  await using handle = await createTestPostgres();
  const { postgres } = handle;

  await postgres.query(`CREATE TYPE mood AS ENUM ('sad', 'it''s "ok"')`);
  await postgres.query(
    sql`CREATE TABLE "2 odd-names" (
      tags text[] not null,
      matrix integer[][],
      big_ids bigint[],
      prices numeric(10, 2)[],
      documents xml[],
      mood mood not null,
      moods mood[],
      code char(3),
      plain_timestamp timestamp,
      plain_time time,
      duration interval,
      "order-by" integer,
      "select" integer
    )`,
  );
  await postgres.query(
    `COMMENT ON COLUMN "2 odd-names".code IS 'Ends the comment */ early'`,
  );

  await using outputDir = await fs.mkdtempDisposable('generated');
  const outputPath = `${outputDir.path}/types.ts`;

  await generateDatabaseTypes({
    outputPath,
    connectionString: postgres.connectionString,
  });

  expect(await fs.readFile(outputPath, 'utf-8')).toMatchInlineSnapshot(`
    "/**
     * TypeScript definitions for database tables
     * Auto-generated from database schema
     */


    /**
     * _2_odd_names table interface
     */
    export interface _2_odd_names {
      /** tags */
      tags: string[];
      /** matrix */
      matrix: number[][] | null;
      /** big_ids */
      big_ids: string[] | null;
      /** prices */
      prices: number[] | null;
      /** documents */
      documents: any | null;
      /** mood */
      mood: "sad" | "it's \\\\\\"ok\\\\\\"";
      /** moods */
      moods: any | null;
      /** code */
      code: string | null; /** Ends the comment *\\/ early */
      /** plain_timestamp */
      plain_timestamp: Date | null;
      /** plain_time */
      plain_time: string | null;
      /** duration */
      duration: any | null;
      /** order-by */
      "order-by": number | null;
      /** select */
      select: number | null;
    }

    /**
     * A new row in 2 odd-names, see _2_odd_names
     */
    export interface New_2_odd_names {
      tags: string[];
      matrix?: number[][] | null;
      big_ids?: string[] | null;
      prices?: number[] | null;
      documents?: any | null;
      mood: "sad" | "it's \\\\\\"ok\\\\\\"";
      moods?: any | null;
      code?: string | null;
      plain_timestamp?: Date | string | null;
      plain_time?: string | null;
      duration?: any | null;
      "order-by"?: number | null;
      select?: number | null;
    }

    /**
     * Database schema interface
     * Maps table names to their respective interfaces
     */
    export interface DB {
      "2 odd-names": _2_odd_names;
    }

    /**
     * New rows for \`sql.spreadInsert<NewDB['table']>()\`
     */
    export interface NewDB {
      "2 odd-names": New_2_odd_names;
    }
    "
  `);
});

test('generateDatabaseTypes fails when the database does not exist', async () => {
  await using handle = await createTestPostgres();
  const url = new URL(handle.postgres.connectionString);
  url.pathname = '/does_not_exist';

  await expect(
    generateDatabaseTypes({
      outputPath: 'unused.ts',
      connectionString: url.toString(),
    }),
  ).rejects.toThrow(
    'Could not read the database structure: database "does_not_exist" does not exist',
  );
});

test('generateDatabaseTypes says why it could not connect', async () => {
  // What `localhost` gives when it is both an IPv6 and an IPv4 address.
  const error = new AggregateError([
    new Error('connect ECONNREFUSED ::1:1'),
    new Error('connect ECONNREFUSED 127.0.0.1:1'),
  ]);
  const connect = vi
    .spyOn(pg.Pool.prototype, 'connect')
    .mockImplementation(() => Promise.reject(error));

  try {
    await expect(
      generateDatabaseTypes({
        outputPath: 'unused.ts',
        connectionString: 'postgresql://localhost:1/x',
      }),
    ).rejects.toMatchObject({
      message:
        'Could not read the database structure: connect ECONNREFUSED ::1:1, connect ECONNREFUSED 127.0.0.1:1',
      cause: error,
    });
  } finally {
    connect.mockRestore();
  }
});

test('generateDatabaseTypes fails clearly when schema does not exist', async () => {
  await using handle = await createTestPostgres();

  await expect(
    generateDatabaseTypes({
      outputPath: 'unused.ts',
      connectionString: handle.postgres.connectionString,
      schema: 'missing_schema',
    }),
  ).rejects.toThrow('Schema "missing_schema" does not exist');
});

test('generateDatabaseTypes disambiguates colliding interface names', async () => {
  await using handle = await createTestPostgres();
  const { postgres } = handle;

  await postgres.query('CREATE TABLE "DB" (id integer not null)');
  await postgres.query('CREATE TABLE "foo-bar" (a integer not null)');
  await postgres.query('CREATE TABLE "foo_bar" (b integer not null)');
  await postgres.query('CREATE TABLE "NewDB" (c integer not null)');
  await postgres.query('CREATE TABLE "NewFoo_bar" (d integer not null)');

  await using outputDir = await fs.mkdtempDisposable('generated');
  const outputPath = `${outputDir.path}/types.ts`;

  await generateDatabaseTypes({
    outputPath,
    connectionString: postgres.connectionString,
  });

  const output = await fs.readFile(outputPath, 'utf-8');

  expect(output).toContain('export interface DB_2');
  expect(output).toContain('export interface Foo_bar');
  expect(output).toContain('export interface Foo_bar_2');
  expect(output).toContain('DB: DB_2;');
  expect(output).toContain('"foo-bar": Foo_bar;');
  expect(output).toContain('foo_bar: Foo_bar_2;');
  expect(output).toContain('NewDB: NewDB_2;');
  expect(output).toContain('NewFoo_bar: NewFoo_bar;');
  // New rows get their names after the rows, so these are the ones that move
  expect(output).toContain('"foo-bar": NewFoo_bar_2;');
  expect(output).toContain('NewDB: NewNewDB_2;');
});

test('generateDatabaseTypes keeps dots in table and column names distinct', async () => {
  await using handle = await createTestPostgres();
  const { postgres } = handle;

  await postgres.query(sql`CREATE TABLE "order.line" (
    id integer GENERATED ALWAYS AS IDENTITY,
    quantity integer NOT NULL
  )`);
  await postgres.query(sql`CREATE TABLE "order" (
    "line.id" integer GENERATED BY DEFAULT AS IDENTITY,
    id integer NOT NULL
  )`);

  await using outputDir = await fs.mkdtempDisposable('generated');
  const outputPath = `${outputDir.path}/types.ts`;

  await generateDatabaseTypes({
    outputPath,
    connectionString: postgres.connectionString,
  });

  const output = await fs.readFile(outputPath, 'utf-8');

  expect(output).toContain(`export interface NewOrder_line {
  quantity: number;
}`);
  expect(output).toContain(`export interface NewOrder {
  "line.id"?: number;
  id: number;
}`);
});

test('generateDatabaseTypes reads each identity row once', async () => {
  await using handle = await createTestPostgres();
  const { postgres } = handle;

  await postgres.query(sql`CREATE TABLE posts (
    id integer GENERATED ALWAYS AS IDENTITY,
    title text, body text
  )`);

  let reads = 0;
  using create = vi.spyOn(postgresModule, 'createPostgres');
  create.mockReturnValueOnce(postgres);
  using all = vi.spyOn(postgres, 'all');
  all.mockResolvedValueOnce([
    {
      get table() {
        reads++;
        return 'posts';
      },
      column: 'id',
      identity: 'a',
    },
  ]);

  await using outputDir = await fs.mkdtempDisposable('generated');

  await generateDatabaseTypes({
    outputPath: `${outputDir.path}/types.ts`,
    connectionString: postgres.connectionString,
  });

  expect(reads).toBe(1);
});

test('generateDatabaseTypes makes NewDB for inserts', async () => {
  await using handle = await createTestPostgres();
  const { postgres } = handle;

  await postgres.query(
    sql`CREATE TABLE new_rows (
      id uuid primary key default gen_random_uuid(),
      always_id integer generated always as identity,
      default_id integer generated by default as identity,
      name text not null,
      nickname text,
      price integer not null,
      price_with_tax integer generated always as (price * 2) stored,
      created_at timestamptz not null default now()
    )`,
  );
  // Identity columns in another schema with the same table name do not count
  await postgres.query('CREATE SCHEMA other');
  await postgres.query(
    'CREATE TABLE other.new_rows (name integer generated always as identity)',
  );

  await using outputDir = await fs.mkdtempDisposable('generated');
  const outputPath = `${outputDir.path}/types.ts`;

  await generateDatabaseTypes({
    outputPath,
    connectionString: postgres.connectionString,
  });

  const output = await fs.readFile(outputPath, 'utf-8');

  expect(output.slice(output.indexOf(' * A new row'))).toMatchInlineSnapshot(`
    " * A new row in new_rows, see New_rows
     */
    export interface NewNew_rows {
      id?: string;
      default_id?: number;
      name: string;
      nickname?: string | null;
      price: number;
      created_at?: Date | string;
    }

    /**
     * Database schema interface
     * Maps table names to their respective interfaces
     */
    export interface DB {
      new_rows: New_rows;
    }

    /**
     * New rows for \`sql.spreadInsert<NewDB['table']>()\`
     */
    export interface NewDB {
      new_rows: NewNew_rows;
    }
    "
  `);
});
