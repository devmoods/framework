/* c8 ignore start */
import './setupTests.config.js';
// oxlint-disable-next-line import/order
import * as crypto from 'node:crypto';

import { createPostgres } from '@devmoods/postgres';
import { type TestProject } from 'vitest/node';

declare module 'vitest' {
  export interface ProvidedContext {
    connectionString: string;
  }
}

/** The tables of the tests: people share projects with tasks. */
const tables = `
create schema app;

create table users (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  email text not null
);

create table projects (
  id uuid primary key default gen_random_uuid(),
  title text not null,
  created_at timestamptz not null default clock_timestamp()
);

create table project_members (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references projects (id) on delete cascade,
  user_id uuid not null references users (id),
  role text not null default 'member',
  joined_at timestamptz not null default clock_timestamp()
);

create table tasks (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references projects (id) on delete cascade,
  title text not null,
  status text not null default 'todo',
  assignee_id uuid references users (id),
  due_on date,
  created_at timestamptz not null default clock_timestamp()
);

create table app.comments (
  id uuid primary key default gen_random_uuid(),
  task_id uuid not null references tasks (id) on delete cascade,
  author_id uuid references users (id),
  body text not null,
  created_at timestamptz not null default clock_timestamp()
);

create table labels (
  id integer primary key generated always as identity,
  name text not null
);
`;

// oxlint-disable-next-line import/no-default-export
export default async function setup(project: TestProject) {
  const base =
    process.env.POSTGRES_URL ?? 'postgresql://localhost:5432/postgres';
  const name = `fate_test_${crypto.randomBytes(6).toString('hex')}`;
  const admin = createPostgres({ url: new URL('/postgres', base).toString() });
  await admin.query(`create database ${name}`);
  const url = new URL(`/${name}`, base).toString();
  const postgres = createPostgres({ url });
  await postgres.query(tables);
  await postgres.end();
  project.provide('connectionString', url);

  return async function teardown() {
    await admin.query(`drop database if exists ${name} with (force)`);
    await admin.end();
  };
}
/* c8 ignore stop */
