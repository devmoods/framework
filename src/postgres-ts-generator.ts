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
    case 'int4':
      return `number${nullableSuffix}`;
    case 'bigint':
    case 'int8':
    case 'bigserial':
    case 'serial':
      return `number${nullableSuffix}`;
    case 'smallint':
    case 'int2':
      return `number${nullableSuffix}`;
    case 'decimal':
    case 'numeric':
    case 'real':
    case 'double precision':
    case 'float':
    case 'float4':
    case 'float8':
      return `number${nullableSuffix}`;
    case 'boolean':
    case 'bool':
      return `boolean${nullableSuffix}`;
    case 'timestamp':
    case 'timestamp with time zone':
    case 'timestamptz':
      return `Date${nullableSuffix}`;
    case 'date':
      return `Date${nullableSuffix}`;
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
    case 'array':
      return `any[]${nullableSuffix}`;
    default:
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
    const comment = column.comment ? ` /** ${column.comment} */` : '';
    interfaceCode += `  /** ${column.name} */\n  ${column.name}: ${tsType};${comment}\n`;
  }

  interfaceCode += '}\n';
  return interfaceCode;
}

/**
 * Generates utility types for a table
 */
function generateUtilityTypes(tableName: string): string {
  const interfaceName = tableName.charAt(0).toUpperCase() + tableName.slice(1);

  return `
/**
 * Type helper for creating new ${tableName} records
 */
export type Create${interfaceName}Input = Omit<${interfaceName}, 'id' | 'created_at' | 'updated_at'> & {
  id?: ${interfaceName}['id'];
  created_at?: Date;
  updated_at?: Date;
};

/**
 * Type helper for updating ${tableName} records
 */
export type Update${interfaceName}Input = Partial<Omit<${interfaceName}, 'id' | 'created_at' | 'updated_at'>>;

/**
 * Type helper for ${tableName} queries with optional fields
 */
export type ${interfaceName}Query = Partial<Pick<${interfaceName}, 'id'>>;
`;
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
 * Generated on: ${new Date().toISOString()}
 */

`;

  const tables = db.schemas.get(schema)?.tables || [];
  const filteredTables = tables.filter((table) => {
    if (includeTables && includeTables.length > 0) {
      return includeTables.includes(table.name);
    }
    return !excludeTables.includes(table.name);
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
