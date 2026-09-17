import * as crypto from 'node:crypto';
import { promises as fs } from 'node:fs';

import { createTestPostgres } from './utils.js';

import { sql } from '../sql.js';
import { generateDatabaseTypes } from '../ts-generator.js';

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
