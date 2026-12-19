import { promises as fs } from 'node:fs';
import { resolve, dirname } from 'node:path';

// Must be `import type`: inline type specifiers leave
// `import {} from 'pg-structure'` in the output, and then every app needs
// pg-structure installed.
// oxlint-disable-next-line import/consistent-type-specifier-style
import type { Column, EnumType, Table, Type } from 'pg-structure';

import { type Client } from 'pg';

import { importOptional } from './importOptional.js';
import { createPostgres } from './postgres.js';
import { sql } from './sql.js';

export interface GenerateDatabaseTypesOptions {
  outputPath: string;
  connectionString: string;
  schema?: string;
  excludeTables?: string[];
  includeTables?: string[];
}

// What `pg` returns for each type with its default parsers.
const TS_TYPES: Record<string, string> = {
  uuid: 'string',
  text: 'string',
  varchar: 'string',
  char: 'string',
  bpchar: 'string',
  character: 'string',
  'character varying': 'string',
  name: 'string',
  citext: 'string',
  xml: 'string',
  integer: 'number',
  int: 'number',
  int2: 'number',
  int4: 'number',
  serial: 'number',
  smallint: 'number',
  oid: 'number',
  // 64 bit integers and decimals do not fit in a JavaScript number
  int8: 'string',
  bigint: 'string',
  bigserial: 'string',
  decimal: 'string',
  numeric: 'string',
  money: 'string',
  real: 'number',
  'double precision': 'number',
  float: 'number',
  float4: 'number',
  float8: 'number',
  boolean: 'boolean',
  bool: 'boolean',
  timestamp: 'Date',
  'timestamp without time zone': 'Date',
  'timestamp with time zone': 'Date',
  timestamptz: 'Date',
  date: 'Date',
  time: 'string',
  'time without time zone': 'string',
  'time with time zone': 'string',
  timetz: 'string',
  json: 'Record<string, any>',
  jsonb: 'Record<string, any>',
  bytea: 'Buffer',
  inet: 'string',
  cidr: 'string',
  macaddr: 'string',
  bit: 'string',
  'bit varying': 'string',
};

// Arrays that `pg` parses in another way than a single value. Decimals become
// numbers, and a type without an array parser comes back as one string.
const ARRAY_ELEMENT_TYPES: Record<string, string | undefined> = {
  numeric: 'number',
  decimal: 'number',
  name: undefined,
  citext: undefined,
  xml: undefined,
  bit: undefined,
  'bit varying': undefined,
};

// `pg` gives these back as strings, but also writes numbers.
const INSERT_NUMBER_TYPES = new Set([
  'int8',
  'bigint',
  'bigserial',
  'decimal',
  'numeric',
]);

const isEnumType = (type: Type): type is EnumType =>
  Array.isArray((type as EnumType).values);

/**
 * Converts the PostgreSQL type of a column to a TypeScript type
 */
function columnToTsType(column: Column, forInsert = false): string {
  const typeName = column.type.name.toLowerCase();
  let tsType: string | undefined = TS_TYPES[typeName];

  if (forInsert && column.arrayDimension === 0) {
    if (INSERT_NUMBER_TYPES.has(typeName)) {
      tsType = 'string | number';
    } else if (tsType === 'Date') {
      // A date can also be written as a string, like '2026-11-30'

      tsType = 'Date | string';
    }
  }

  if (column.arrayDimension > 0) {
    const elementType =
      typeName in ARRAY_ELEMENT_TYPES ? ARRAY_ELEMENT_TYPES[typeName] : tsType;
    tsType =
      elementType && `${elementType}${'[]'.repeat(column.arrayDimension)}`;
  } else if (isEnumType(column.type)) {
    tsType = column.type.values
      .map((value) => JSON.stringify(value))
      .join(' | ');
  }

  return `${tsType || 'any'}${column.notNull ? '' : ' | null'}`;
}

/**
 * Table and column names can be any string in PostgreSQL.
 */
const toPropertyName = (name: string) =>
  /^[A-Za-z_$][\w$]*$/.test(name) ? name : JSON.stringify(name);

function toInterfaceName(tableName: string) {
  const name = tableName.replace(/[^\w$]/g, '_');
  const interfaceName = name.charAt(0).toUpperCase() + name.slice(1);
  return /^\d/.test(interfaceName) ? `_${interfaceName}` : interfaceName;
}

const toComment = (text: string) => text.replaceAll('*/', '*\\/');

/**
 * pg-structure runs its queries in parallel on one client, which pg 9 removes.
 * A pool with one connection runs them one at a time instead.
 */
async function readStructure(connectionString: string, schema: string) {
  // pg-structure is an optional peer dependency: only this code generator
  // uses it.
  const { pgStructure } = await importOptional(
    'pg-structure',
    () => import('pg-structure/dist/main.js'),
    'generateDatabaseTypes()',
  );
  const postgres = createPostgres({
    url: connectionString,
    max: 1,
    printSql: false,
  });
  const client = {
    connect: async () => {},
    query: postgres.query,
    // pg-structure does not wait for this, so the pool is ended below.
    end: async () => {},
  };
  try {
    const db = await pgStructure(client as unknown as Client);
    // pg-structure does not read identity columns, which have no default.
    const identities = await postgres.all<{
      table: string;
      column: string;
      identity: 'a' | 'd';
    }>(sql`
      SELECT c.relname AS "table", a.attname AS "column", a.attidentity AS "identity"
      FROM pg_attribute a
      JOIN pg_class c ON c.oid = a.attrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = ${schema} AND a.attidentity <> '' AND NOT a.attisdropped
    `);
    return {
      db,
      identityOf: (column: Column) =>
        identities.find(
          (row) =>
            row.table === column.parent.name && row.column === column.name,
        )?.identity,
    };
  } catch (error: any) {
    // A failed connection to `localhost` is an AggregateError without a message,
    // with one error for each address.
    const errors: Error[] = error.errors ?? [error];
    const reason = errors.map((e) => e.message).join(', ');
    throw new Error(`Could not read the database structure: ${reason}`, {
      cause: error,
    });
  } finally {
    await postgres.end();
  }
}

/**
 * Generates TypeScript interface for a table
 */
function generateTableInterface(table: Table, interfaceName: string): string {
  let interfaceCode = `\n/**\n * ${interfaceName} table interface\n */\nexport interface ${interfaceName} {\n`;

  for (const column of table.columns) {
    const tsType = columnToTsType(column);
    const comment = column.comment
      ? ` /** ${toComment(column.comment)} */`
      : '';
    interfaceCode += `  /** ${toComment(column.name)} */\n  ${toPropertyName(column.name)}: ${tsType};${comment}\n`;
  }

  interfaceCode += '}\n';
  return interfaceCode;
}

/**
 * Generates the interface for a new row, for `sql.spreadInsert()`. A column
 * with a default, an identity or `NULL` can be left out. Generated columns and
 * `GENERATED ALWAYS AS IDENTITY` can not be given, so they are not there.
 */
function generateInsertInterface(
  table: Table,
  interfaceName: string,
  rowInterfaceName: string,
  identityOf: (column: Column) => 'a' | 'd' | undefined,
): string {
  let interfaceCode = `\n/**\n * A new row in ${toComment(table.name)}, see ${rowInterfaceName}\n */\nexport interface ${interfaceName} {\n`;

  for (const column of table.columns) {
    const identity = identityOf(column);
    if (column.isGenerated || identity === 'a') {
      continue;
    }
    const optional =
      identity === 'd' ||
      column.defaultWithTypeCast !== null ||
      !column.notNull;
    interfaceCode += `  ${toPropertyName(column.name)}${optional ? '?' : ''}: ${columnToTsType(column, true)};\n`;
  }

  interfaceCode += '}\n';
  return interfaceCode;
}

/**
 * Generates complete TypeScript definitions from database schema
 */
export async function generateDatabaseTypes(
  options: GenerateDatabaseTypesOptions,
): Promise<void> {
  const {
    outputPath,
    connectionString,
    schema = 'public',
    excludeTables = ['migrations', 'migration_lock'],
    includeTables,
  } = options;

  // Connect to database and get schema
  const { db, identityOf } = await readStructure(connectionString, schema);

  let output = `/**
 * TypeScript definitions for database tables
 * Auto-generated from database schema
 */

`;

  const dbSchema = db.schemas.find((item) => item.name === schema);
  if (!dbSchema) {
    throw new Error(`Schema "${schema}" does not exist`);
  }

  const tables = dbSchema.tables;
  const filteredTables = tables.filter((table) => {
    return (
      !excludeTables.includes(table.name) &&
      (!includeTables || includeTables.includes(table.name))
    );
  });

  // Avoid interface merging when two table names normalize to the same
  // identifier, or when a table would collide with the DB schema interface.
  const usedInterfaceNames = new Set<string>(['DB', 'NewDB']);
  const uniqueName = (baseName: string) => {
    let candidate = baseName;
    let suffix = 2;
    while (usedInterfaceNames.has(candidate)) {
      candidate = `${baseName}_${suffix}`;
      suffix++;
    }
    usedInterfaceNames.add(candidate);
    return candidate;
  };
  const interfaceNames = new Map<Table, string>();
  for (const table of filteredTables) {
    interfaceNames.set(table, uniqueName(toInterfaceName(table.name)));
  }
  // After all the row names, so these never change the name of a row.
  const insertNames = new Map<Table, string>();
  for (const table of filteredTables) {
    insertNames.set(table, uniqueName(`New${interfaceNames.get(table)!}`));
  }

  // Generate table interfaces
  for (const table of filteredTables) {
    output += generateTableInterface(table, interfaceNames.get(table)!);
    output += generateInsertInterface(
      table,
      insertNames.get(table)!,
      interfaceNames.get(table)!,
      identityOf,
    );
  }

  // Generate DB interface
  output +=
    '\n/**\n * Database schema interface\n * Maps table names to their respective interfaces\n */\nexport interface DB {\n';
  for (const table of filteredTables) {
    output += `  ${toPropertyName(table.name)}: ${interfaceNames.get(table)!};\n`;
  }
  output += '}\n';

  output +=
    "\n/**\n * New rows for `sql.spreadInsert<NewDB['table']>()`\n */\nexport interface NewDB {\n";
  for (const table of filteredTables) {
    output += `  ${toPropertyName(table.name)}: ${insertNames.get(table)!};\n`;
  }
  output += '}\n';

  // Ensure output directory exists
  const outputDir = dirname(resolve(outputPath));
  await fs.mkdir(outputDir, { recursive: true });

  // Write the generated types
  await fs.writeFile(resolve(outputPath), output, 'utf-8');
}
