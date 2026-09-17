import { promises as fs } from 'node:fs';
import { resolve, dirname } from 'node:path';

import { type Type, type Table } from 'pg-structure';
import { pgStructure } from 'pg-structure/dist/main.js';

export interface GenerateDatabaseTypesOptions {
  outputPath: string;
  connectionString: string;
  schema?: string;
  excludeTables?: string[];
  includeTables?: string[];
}

/**
 * Converts PostgreSQL data type to TypeScript type
 */
function pgTypeToTsType(pgType: Type, isNullable: boolean): string {
  const nullableSuffix = isNullable ? ' | null' : '';

  /* v8 ignore next -- @preserve */
  switch (pgType.name.toLowerCase()) {
    case 'uuid':
      return `string${nullableSuffix}`;
    case 'text':
    case 'varchar':
    case 'char':
    case 'character varying':
      return `string${nullableSuffix}`;
    case 'integer':
    case 'int':
    case 'int2':
    case 'int4':
    case 'int8':
    case 'serial':
    case 'smallint':
      return `number${nullableSuffix}`;
    case 'bigint':
    case 'bigserial':
    case 'decimal':
    case 'numeric':
      return `string${nullableSuffix}`;
    /* c8 ignore next 1 */
    case 'real':
    case 'double precision':
    case 'float':
    case 'float4':
    case 'float8':
      return `number${nullableSuffix}`;
    case 'boolean':
    case 'bool':
      return `boolean${nullableSuffix}`;
    /* c8 ignore next 1 */
    case 'timestamp':
    case 'timestamp with time zone':
    case 'timestamptz':
      return `Date${nullableSuffix}`;
    case 'date':
      return `Date${nullableSuffix}`;
    /* c8 ignore next 1 */
    case 'time':
    case 'time with time zone':
      return `string${nullableSuffix}`;
    case 'json':
    case 'jsonb':
      return `Record<string, any>${nullableSuffix}`;
    case 'bytea':
      return `Buffer${nullableSuffix}`;
    case 'inet':
    case 'cidr':
      return `string${nullableSuffix}`;
    /* v8 ignore next -- @preserve */
    case 'array':
      /* v8 ignore next -- @preserve */
      return `any[]${nullableSuffix}`;
    /* v8 ignore next -- @preserve */
    default:
      /* v8 ignore next -- @preserve */
      return `any${nullableSuffix}`;
  }
}

/**
 * Generates TypeScript interface for a table
 */
function generateTableInterface(table: Table, tableName: string): string {
  const interfaceName = tableName.charAt(0).toUpperCase() + tableName.slice(1);
  let interfaceCode = `\n/**\n * ${interfaceName} table interface\n */\nexport interface ${interfaceName} {\n`;

  for (const column of table.columns) {
    const tsType = pgTypeToTsType(column.type, !column.notNull);
    /* v8 ignore next -- @preserve */
    const comment = column.comment ? ` /** ${column.comment} */` : '';
    interfaceCode += `  /** ${column.name} */\n  ${column.name}: ${tsType};${comment}\n`;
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
  const db = await pgStructure(connectionString);

  let output = `/**
 * TypeScript definitions for database tables
 * Auto-generated from database schema
 */

`;

  const tables = db.schemas.get(schema)!.tables;
  const filteredTables = tables.filter((table) => {
    return (
      !excludeTables.includes(table.name) &&
      (!includeTables || includeTables.includes(table.name))
    );
  });

  // Generate table interfaces
  for (const table of filteredTables) {
    output += generateTableInterface(table, table.name);
  }

  // Generate DB interface
  output +=
    '\n/**\n * Database schema interface\n * Maps table names to their respective interfaces\n */\nexport interface DB {\n';
  for (const table of filteredTables) {
    const interfaceName =
      table.name.charAt(0).toUpperCase() + table.name.slice(1);
    output += `  ${table.name}: ${interfaceName};\n`;
  }
  output += '}\n';

  // Ensure output directory exists
  const outputDir = dirname(resolve(outputPath));
  await fs.mkdir(outputDir, { recursive: true });

  // Write the generated types
  await fs.writeFile(resolve(outputPath), output, 'utf-8');
}
