import { promises as fs } from 'node:fs';
import { resolve, dirname } from 'node:path';

import { type Client } from 'pg';
import {
  type Column,
  type EnumType,
  type Table,
  type Type,
} from 'pg-structure';
import { pgStructure } from 'pg-structure/dist/main.js';

import { createPostgres } from './postgres.js';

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

const isEnumType = (type: Type): type is EnumType =>
  Array.isArray((type as EnumType).values);

/**
 * Converts the PostgreSQL type of a column to a TypeScript type
 */
function columnToTsType(column: Column): string {
  const typeName = column.type.name.toLowerCase();
  let tsType: string | undefined = TS_TYPES[typeName];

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
async function readStructure(connectionString: string) {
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
    return await pgStructure(client as unknown as Client);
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
  const db = await readStructure(connectionString);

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
  const usedInterfaceNames = new Set<string>(['DB']);
  const interfaceNames = new Map<Table, string>();
  for (const table of filteredTables) {
    const baseName = toInterfaceName(table.name);
    let candidate = baseName;
    let suffix = 2;
    while (usedInterfaceNames.has(candidate)) {
      candidate = `${baseName}_${suffix}`;
      suffix++;
    }
    usedInterfaceNames.add(candidate);
    interfaceNames.set(table, candidate);
  }

  // Generate table interfaces
  for (const table of filteredTables) {
    output += generateTableInterface(table, interfaceNames.get(table)!);
  }

  // Generate DB interface
  output +=
    '\n/**\n * Database schema interface\n * Maps table names to their respective interfaces\n */\nexport interface DB {\n';
  for (const table of filteredTables) {
    output += `  ${toPropertyName(table.name)}: ${interfaceNames.get(table)!};\n`;
  }
  output += '}\n';

  // Ensure output directory exists
  const outputDir = dirname(resolve(outputPath));
  await fs.mkdir(outputDir, { recursive: true });

  // Write the generated types
  await fs.writeFile(resolve(outputPath), output, 'utf-8');
}
