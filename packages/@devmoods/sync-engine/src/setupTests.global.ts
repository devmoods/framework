/* c8 ignore start */
import './setupTests.config.js';
// oxlint-disable-next-line import/order
import * as crypto from 'node:crypto';

import { createPostgres } from '@devmoods/express-extras';
import { type TestProject } from 'vitest/node';

import { syncTables } from './server.js';

declare module 'vitest' {
  export interface ProvidedContext {
    connectionString: string;
  }
}

/** Tables for the entities the tests sync: projects > tasks > subtasks. */
const testTables = `
create table projects (
  id uuid primary key,
  space_id text not null,
  name text not null,
  created_by text,
  updated_at timestamptz not null default now(),
  deleted_at timestamptz
);

create table tasks (
  id text primary key,
  space_id text not null,
  project_id uuid references projects (id),
  title text not null,
  done boolean not null default false,
  due_at timestamptz,
  updated_at timestamptz not null default now(),
  deleted_at timestamptz
);

create table subtasks (
  id text primary key,
  space_id text not null,
  task_id text not null references tasks (id),
  title text not null,
  updated_at timestamptz not null default now(),
  deleted_at timestamptz
);
`;

// oxlint-disable-next-line import/no-default-export
export default async function setup(project: TestProject) {
  const base =
    process.env.POSTGRES_URL ?? 'postgresql://localhost:5432/postgres';
  const name = `sync_engine_test_${crypto.randomBytes(6).toString('hex')}`;
  const admin = createPostgres({
    url: new URL('/postgres', base).toString(),
    printSql: false,
  });
  await admin.query(`create database ${name}`);
  const url = new URL(`/${name}`, base).toString();
  const postgres = createPostgres({ url, printSql: false });
  await postgres.query(syncTables);
  await postgres.query(testTables);
  await postgres.end();
  project.provide('connectionString', url);

  return async function teardown() {
    await admin.query(`drop database if exists ${name} with (force)`);
    await admin.end();
  };
}
/* c8 ignore stop */
