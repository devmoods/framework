import { NotFound, readEnv } from '@devmoods/express-extras';
import { type Column, type Table } from 'pg-structure';
import { pgStructure } from 'pg-structure/dist/main.js';

import { type DisplayType, type TableDefinition } from '../types.js';

const getDisplayType = (dbType: string): DisplayType => {
  switch (dbType) {
    case 'jsonb':
    case 'json':
      return 'json';
    case 'character varying':
    case 'text':
    case 'tstzrange':
    case 'bytea':
    case 'uuid':
      return 'string';
    case 'date':
      return 'date';
    case 'timestamp without time zone':
    case 'timestamp with time zone':
      return 'datetime';
    case 'interval':
      return 'duration';
    case 'integer':
    case 'numeric':
    case 'smallint':
    case 'bigint':
      return 'number';
    case 'boolean':
      return 'boolean';
    default:
      return 'string';
  }
};

type PrimitiveType = 'string' | 'number' | 'boolean';

const getPrimitiveType = (dbType: string): PrimitiveType => {
  switch (dbType) {
    case 'character varying':
    case 'timestamp without time zone':
    case 'timestamp with time zone':
    case 'text':
    case 'date':
    case 'jsonb':
    case 'tstzrange':
    case 'bytea':
    case 'uuid':
      return 'string';
    case 'integer':
    case 'smallint':
      return 'number';
    case 'numeric':
    case 'bigint':
      return 'string';
    case 'boolean':
      return 'boolean';
    default:
      return 'string';
  }
};

function stripStringValue(value: string): string | null {
  if (value.startsWith('nextval(')) {
    return null;
  }

  if (value.includes('now()')) {
    return null;
  }

  // Default values are quoted like 'this'
  return value.slice(1, -1);
}

function getDefault(value: unknown) {
  if (typeof value === 'string') {
    return stripStringValue(value);
  }

  return value;
}

function toJsonSchemaProperty(column: Column) {
  const defaultValue = getDefault(column.default);
  const type = getPrimitiveType(column.type.name);
  const description = column.comment;

  if (column.arrayDimension > 0) {
    return {
      type: 'array',
      title: column.name,
      items: { type },
      default: defaultValue || [],
      description,
    };
  }
  const $bitiforms: Record<string, unknown> = {};
  if (column.isForeignKey) {
    $bitiforms.widget = 'ForeignKeyWidget';
    $bitiforms.widgetProps = {
      foreignTable: column.foreignKeys.at(0)?.referencedTable.name,
      foreignColumn: column.foreignKeys.at(0)?.referencedColumns.at(0)?.name,
    };
  }

  return {
    type,
    title: column.name,
    default: defaultValue,
    description,
    $bitiforms,
  };
}

const tableCache = new Map<
  string,
  Awaited<ReturnType<typeof readTables>>['tables'][0]
>();

function toJsonSchema(table: Table) {
  const required = [];
  const properties: Record<string, any> = {};

  for (const column of table.columns) {
    properties[column.name] = toJsonSchemaProperty(column);
    if (column.notNull && !column.isSerial && column.default == null) {
      required.push(column.name);
    }
  }
  return {
    type: 'object',
    properties,
    required,
  } as const;
}

export async function getTable(
  tableId: string,
  connectionString = readEnv('POSTGRES_URL'),
) {
  const cacheKey = `${connectionString}\0${tableId}`;
  if (!tableCache.has(cacheKey)) {
    await readTables(connectionString);
  }

  const value = tableCache.get(cacheKey);

  if (value == null) {
    throw NotFound();
  }

  return value;
}

export async function readTables(connectionString = readEnv('POSTGRES_URL')) {
  const structure = await pgStructure({
    connectionString,
  });

  const toMetadata = (column: Column) => ({
    type: getPrimitiveType(column.type.name),
    displayType: getDisplayType(column.type.name),
    dbType: column.type.name,
    foreignKeys: column.foreignKeys.mapToArray((fk) => ({
      table: fk.referencedTable.name,
      column: fk.referencedColumns.at(0)!.name,
    })),
  });

  const toBelongsTo = (table: Table) => {
    return table.belongsToTables.mapToArray((t) => {
      const foreignKey = t
        .getForeignKeysFrom(table.name)
        .mapToArray((fk) => fk.columns.at(0)?.name)
        .at(0)!;

      const belongsToTableColumns = t.columns.mapToArray((c) => c.name);
      return {
        foreignKey,
        belongsToTable: t.name,
        includeColumnNames: belongsToTableColumns.map(
          (c) => `${foreignKey.replace(/_id$/, '')}__${c}`,
        ),
      };
    });
  };

  const tables: TableDefinition[] = [];
  for (const table of structure.tables) {
    const belongsTo = toBelongsTo(table);
    const columnsArray = table.columns.mapToArray((column) => column);
    const primaryKeyColumns =
      table.primaryKey?.columns.mapToArray((column) => column.name) ?? [];
    tables.push({
      tableName: table.name,
      primaryKey:
        primaryKeyColumns.length === 1 ? primaryKeyColumns.at(0)! : null,
      belongsTo,
      columnNames: columnsArray.map((column) => column.name),
      relatedColumnNames: belongsTo.flatMap((b) => b.includeColumnNames),
      columnMetadata: Object.fromEntries(
        columnsArray.map((column) => [column.name, toMetadata(column)]),
      ),
      schema: toJsonSchema(table),
    });
  }

  const cachePrefix = `${connectionString}\0`;
  for (const key of tableCache.keys()) {
    if (key.startsWith(cachePrefix)) {
      tableCache.delete(key);
    }
  }
  for (const table of tables) {
    tableCache.set(`${cachePrefix}${table.tableName}`, table);
  }

  return {
    databaseName: new URL(connectionString!).pathname.slice(1),
    tables,
  };
}
