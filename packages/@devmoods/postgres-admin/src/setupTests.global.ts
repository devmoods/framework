/* c8 ignore start */
import 'dotenv/config';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

function getTestDatabaseName() {
  const connectionString = process.env.POSTGRES_URL;

  if (!connectionString) {
    throw new Error('POSTGRES_URL is required');
  }

  const databaseName = new URL(connectionString).pathname.slice(1);

  if (!/^\w+$/.test(databaseName)) {
    throw new Error(`Unsafe test database name: ${databaseName}`);
  }

  return databaseName;
}

async function psql(database: string, sql: string) {
  await execFileAsync('psql', [
    '--dbname',
    `postgresql://localhost:5432/${database}`,
    '--set',
    'ON_ERROR_STOP=1',
    '--quiet',
    '--command',
    sql,
  ]);
}

// oxlint-disable-next-line import/no-default-export
export default async function setup() {
  const databaseName = getTestDatabaseName();

  await psql('postgres', `DROP DATABASE IF EXISTS ${databaseName}`);
  await psql('postgres', `CREATE DATABASE ${databaseName}`);
  await psql(
    databaseName,
    `
      CREATE TABLE users (
        id serial PRIMARY KEY,
        name text NOT NULL
      );

      CREATE TABLE posts (
        id serial PRIMARY KEY,
        user_id integer NOT NULL REFERENCES users(id),
        editor_id integer REFERENCES users(id),
        title text NOT NULL
      );

      CREATE TABLE settings (
        key text PRIMARY KEY,
        value jsonb NOT NULL,
        precise_number numeric NOT NULL DEFAULT 12345678901234567890,
        updated_at timestamp with time zone NOT NULL DEFAULT now()
      );

      CREATE TABLE translations (
        locale text NOT NULL,
        key text NOT NULL,
        value text NOT NULL,
        PRIMARY KEY (locale, key)
      );

      CREATE TABLE identity_items (
        id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        base integer NOT NULL DEFAULT 2,
        doubled integer GENERATED ALWAYS AS (base * 2) STORED,
        created_at timestamp with time zone NOT NULL DEFAULT now()
      );

      CREATE SCHEMA audit;
      CREATE TABLE audit.settings (
        key text PRIMARY KEY,
        value text NOT NULL
      );
    `,
  );

  return async function teardown() {
    await psql('postgres', `DROP DATABASE IF EXISTS ${databaseName}`);
  };
}
/* c8 ignore stop */
