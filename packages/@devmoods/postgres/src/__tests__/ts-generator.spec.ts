import * as crypto from 'node:crypto';
import { promises as fs } from 'node:fs';

import * as pg from 'pg';

import { createTestPostgres } from './utils.js';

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
     * Database schema interface
     * Maps table names to their respective interfaces
     */
    export interface DB {
      "2 odd-names": _2_odd_names;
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
});
