import { createPostgres, sql } from '@devmoods/express-extras';
import { Column, Table } from 'pg-structure';
import { afterAll, expect, test, vi } from 'vitest';

import { getFreshTable, getTable, readTables } from '../structure.js';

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

test('readTables groups foreign keys, checks and unique indexes by table', async () => {
  const keys = vi.spyOn(Table.prototype, 'foreignKeys', 'get');
  const checks = vi.spyOn(Table.prototype, 'checkConstraints', 'get');
  const indexes = vi.spyOn(Column.prototype, 'indexes', 'get');

  try {
    const { tables } = await readTables();

    expect(keys).toHaveBeenCalledTimes(tables.length);
    expect(checks).toHaveBeenCalledTimes(tables.length);
    expect(indexes).not.toHaveBeenCalled();
  } finally {
    keys.mockRestore();
    checks.mockRestore();
    indexes.mockRestore();
  }
});

test('the form uses the first key and row metadata keeps each single-column key', async () => {
  const postgres = createPostgres();

  try {
    await postgres.query(sql`
      CREATE SCHEMA links;
      CREATE TABLE links.people (name text PRIMARY KEY);
      CREATE TABLE links.members (name text PRIMARY KEY REFERENCES links.people);
      CREATE TABLE links.teams (name text, region text, PRIMARY KEY (name, region));
      CREATE TABLE links.tasks (
        owner text,
        team text,
        region text,
        CONSTRAINT a_member FOREIGN KEY (owner) REFERENCES links.members,
        CONSTRAINT b_person FOREIGN KEY (owner) REFERENCES links.people,
        FOREIGN KEY (team, region) REFERENCES links.teams
      );
    `);

    const { tables } = await readTables(postgres.connectionString, postgres);
    const { columnMetadata, schema } = tables.find(
      (table) => table.tableId === 'links.tasks',
    )!;

    expect(columnMetadata.owner.foreignKeys.map((key) => key.tableId)).toEqual([
      'links.members',
      'links.people',
    ]);
    expect(schema.properties.owner).toMatchObject({
      'x-form': { widgetProps: { foreignTable: 'links.members' } },
    });
    expect(columnMetadata.region).toMatchObject({
      allowsEmptyText: false,
      foreignKeys: [],
    });
    expect(schema.properties.region).toMatchObject({
      'x-form': { widgetProps: { foreignTable: 'links.teams' } },
    });
  } finally {
    await postgres.query('DROP SCHEMA IF EXISTS links CASCADE');
    await postgres.end();
  }
});

test('readTables refreshes cached table metadata', async () => {
  const postgres = createPostgres();
  const tableName = `metadata_refresh_${crypto.randomUUID().replaceAll('-', '')}`;

  try {
    await readTables(postgres.connectionString);
    await postgres.query(
      sql`CREATE TABLE ${sql.identifier(tableName)} (id serial PRIMARY KEY)`,
    );
    await readTables(postgres.connectionString);

    await expect(
      getTable(`public.${tableName}`, postgres.connectionString),
    ).resolves.toMatchObject({ tableName });
  } finally {
    await postgres.end();
  }
});

test('getFreshTable shares a read that runs, and else reads again', async () => {
  const postgres = createPostgres();
  const tableName = `fresh_${crypto.randomUUID().replaceAll('-', '')}`;
  const table = sql.identifier(tableName);
  const query = vi.spyOn(postgres.getCurrentPool(), 'query');
  const getFresh = () =>
    getFreshTable(tableName, postgres.connectionString, postgres);

  // Each read of the schema has one query for the identity columns.
  const countReads = () =>
    query.mock.calls.filter(([text]) =>
      String(text).includes("is_identity = 'YES'"),
    ).length;

  try {
    await postgres.query(sql`CREATE TABLE ${table} (id serial PRIMARY KEY)`);
    const [, shared] = await Promise.all([
      readTables(postgres.connectionString, postgres),
      getFresh(),
    ]);

    expect(shared.columnNames).toEqual(['id']);
    expect(countReads()).toBe(1);

    await postgres.query(sql`ALTER TABLE ${table} ADD COLUMN name text`);
    const again = await getFresh();

    expect(again.columnNames).toEqual(['id', 'name']);
    expect(countReads()).toBe(2);

    query.mockRejectedValueOnce(new Error('db down'));

    await expect(getFresh()).rejects.toThrow('db down');
    await expect(getFresh()).resolves.toMatchObject({ tableName });
  } finally {
    await postgres.query(sql`DROP TABLE IF EXISTS ${table}`);
    await postgres.end();
  }
});

test('the form fields and metadata fit the column types', async () => {
  const postgres = createPostgres();

  try {
    await postgres.query(sql`
      CREATE SCHEMA fields;
      CREATE TYPE fields.mood AS ENUM ('sad', 'it''s ok');
      CREATE TYPE fields.with_empty AS ENUM ('', 'a');
      CREATE DOMAIN fields.day AS date;
      CREATE DOMAIN fields.birthday AS fields.day;
      CREATE DOMAIN fields.tags AS text[];
      CREATE TABLE fields.items (
        id serial PRIMARY KEY,
        slug text NOT NULL UNIQUE,
        email text UNIQUE,
        region text,
        code text,
        alias text,
        UNIQUE (region, code),
        unique_tags text[] UNIQUE,
        body text,
        short varchar(20),
        long varchar,
        day date DEFAULT '2027-01-01',
        days date[],
        birthday fields.birthday,
        tags fields.tags,
        local_time timestamp,
        instant timestamptz,
        data jsonb DEFAULT '{"a": 1}',
        raw json,
        mood fields.mood NOT NULL DEFAULT 'it''s ok',
        moods fields.mood[],
        with_empty fields.with_empty,
        ratio double precision DEFAULT 1.5,
        amount numeric DEFAULT 10,
        count integer DEFAULT 3
      );
      CREATE INDEX ON fields.items (body);
      CREATE UNIQUE INDEX ON fields.items (lower(alias));
    `);
    await readTables(postgres.connectionString);
    const { schema, columnMetadata } = await getTable(
      'fields.items',
      postgres.connectionString,
    );
    const widgets = Object.fromEntries(
      Object.entries(schema.properties).map(([name, property]) => {
        const field = (property.items ?? property) as {
          'x-form'?: { widget: string };
        };
        return [name, field['x-form']?.widget];
      }),
    );

    expect(widgets).toEqual({
      id: undefined,
      slug: undefined,
      email: undefined,
      region: undefined,
      code: undefined,
      alias: 'LongTextWidget',
      unique_tags: undefined,
      body: 'LongTextWidget',
      short: undefined,
      long: 'LongTextWidget',
      day: 'DateColumnWidget',
      days: 'DateColumnWidget',
      birthday: 'DateColumnWidget',
      tags: undefined,
      local_time: 'DateTimeWidget',
      instant: 'DateTimeWidget',
      data: 'JsonWidget',
      raw: 'JsonWidget',
      mood: 'ChoiceWidget',
      moods: 'ChoiceWidget',
      with_empty: undefined,
      ratio: undefined,
      amount: undefined,
      count: undefined,
    });
    expect(schema.properties).toMatchObject({
      day: { type: 'string', title: 'day', default: '2027-01-01' },
      days: { type: 'array', items: { type: 'string' } },
      tags: { type: 'array', items: { type: 'string' } },
      local_time: { 'x-form': { widgetProps: { hasTimeZone: false } } },
      instant: { 'x-form': { widgetProps: { hasTimeZone: true } } },
      data: { type: 'string', format: 'json', default: '{"a": 1}' },
      mood: {
        enum: ['sad', "it's ok"],
        default: "it's ok",
        'x-form': { widgetProps: { nullable: false } },
      },
      moods: { type: 'array', items: { enum: ['sad', "it's ok"] } },
      ratio: { type: 'string', default: '1.5' },
      amount: { type: 'string', default: '10' },
      count: { type: 'number', default: 3 },
    });

    expect(columnMetadata.birthday).toMatchObject({
      dbType: 'date',
      displayType: 'date',
      isArray: false,
    });
    expect(columnMetadata.tags).toMatchObject({
      dbType: 'text',
      isArray: true,
    });
    expect(
      Object.keys(columnMetadata).filter(
        (name) => columnMetadata[name].allowsEmptyText,
      ),
    ).toEqual([
      'slug',
      'alias',
      'unique_tags',
      'body',
      'short',
      'long',
      'tags',
    ]);
  } finally {
    await postgres.query('DROP SCHEMA IF EXISTS fields CASCADE');
    await postgres.end();
  }
});

test('check (x in (...)) gives the choices, other checks do not', async () => {
  const postgres = createPostgres();

  try {
    await postgres.query(sql`
      CREATE SCHEMA checks;
      CREATE TABLE checks.items (
        a_text text CHECK (a_text IN ('confirmed', 'can''celled', 'a], b\\c')),
        a_varchar varchar CHECK (a_varchar IN ('a', 'b')),
        a_varchar_20 varchar(20) CHECK (a_varchar_20 IN ('a', 'b')),
        a_char char(3) CHECK (a_char IN ('a', 'b')),
        "Quoted ""name" text CHECK ("Quoted ""name" IN ('a', 'b')),
        two_checks text CHECK (length(two_checks) = 1) CHECK (two_checks IN ('a', 'b')),
        status text CONSTRAINT z_status CHECK (status IN ('new', 'done'))
          CONSTRAINT a_status CHECK (status IN ('done', 'sent')),
        with_empty text CHECK (with_empty IN ('', 'a')),
        with_or text CHECK (with_or IN ('a', 'b') OR length(with_or) > 5),
        with_and text CHECK (with_and IN ('a', 'b') AND length(with_and) > 5),
        with_not text CHECK (with_not NOT IN ('a', 'b')),
        with_lower text CHECK (lower(with_lower) IN ('a', 'b')),
        with_null text CHECK (with_null IN ('a', NULL)),
        a_number integer CHECK (a_number IN (1, 2)),
        other text CHECK (other <> '')
      );
    `);
    await readTables(postgres.connectionString);
    const { schema, columnMetadata } = await getTable(
      'checks.items',
      postgres.connectionString,
    );
    const choices = Object.fromEntries(
      Object.entries(schema.properties)
        .filter(([, property]) => 'enum' in property)
        .map(([name, property]) => [name, property.enum]),
    );

    expect(choices).toEqual({
      a_text: ['confirmed', "can'celled", 'a], b\\c'],
      a_varchar: ['a', 'b'],
      a_varchar_20: ['a', 'b'],
      a_char: ['a', 'b'],
      'Quoted "name': ['a', 'b'],
      two_checks: ['a', 'b'],
      status: ['done', 'sent'],
    });
    expect(columnMetadata.status.allowsEmptyText).toBe(false);
    expect(columnMetadata.with_empty.allowsEmptyText).toBe(true);
  } finally {
    await postgres.query('DROP SCHEMA IF EXISTS checks CASCADE');
    await postgres.end();
  }
});

test('readTables reuses the given pool without logging SQL', async () => {
  const onLogStatement = vi.fn();
  const postgres = createPostgres({ printSql: true, onLogStatement });

  try {
    const querySpy = vi.spyOn(postgres.getCurrentPool(), 'query');
    const result = await readTables(postgres.connectionString, postgres);

    expect(result.tables.length).toBeGreaterThan(0);
    expect(querySpy).toHaveBeenCalled();
    expect(onLogStatement).not.toHaveBeenCalled();

    // The caller's pool stays open.
    await expect(postgres.query(sql`SELECT 1`)).resolves.toBeDefined();
  } finally {
    await postgres.end();
  }
});

test('readTables keeps cached metadata when reading fails', async () => {
  const postgres = createPostgres();

  try {
    const { tables } = await readTables(postgres.connectionString, postgres);
    const existing = tables[0];

    expect(existing).toBeDefined();

    vi.spyOn(postgres.getCurrentPool(), 'query').mockRejectedValueOnce(
      new Error('db down'),
    );

    await expect(
      readTables(postgres.connectionString, postgres),
    ).rejects.toThrow('db down');
    await expect(
      getTable(existing.tableId, postgres.connectionString, postgres),
    ).resolves.toEqual(existing);
  } finally {
    await postgres.end();
  }
});
