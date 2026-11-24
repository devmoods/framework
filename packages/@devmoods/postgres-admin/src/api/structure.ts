import {
  createPostgres,
  NotFound,
  readEnv,
  sql,
} from '@devmoods/express-extras';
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

function getDefault(column: Column): unknown {
  const value = column.default;
  if (typeof value !== 'string') {
    return value;
  }

  if (value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1).replaceAll("''", "'");
  }

  if (column.type.name === 'boolean') {
    if (value === 'true') {
      return true;
    }
    if (value === 'false') {
      return false;
    }
  }

  if (/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(value)) {
    return ['numeric', 'bigint'].includes(column.type.name)
      ? value
      : Number(value);
  }

  // Expressions must be evaluated by PostgreSQL, not copied into the form.
  return undefined;
}

function toJsonSchemaProperty(
  column: Column,
  tableId: (table: Table) => string,
) {
  const defaultValue = getDefault(column);
  const type = getPrimitiveType(column.type.name);
  const description = column.comment;

  if (column.arrayDimension > 0) {
    return {
      type: 'array',
      title: column.name,
      items: { type },
      description,
    };
  }
  const $bitiforms: Record<string, unknown> = {};
  if (column.isForeignKey) {
    const foreignKey = column.foreignKeys.at(0);
    $bitiforms.widget = 'ForeignKeyWidget';
    $bitiforms.widgetProps = {
      foreignTable: foreignKey
        ? tableId(foreignKey.referencedTable)
        : undefined,
      foreignColumn: foreignKey?.referencedColumns.at(0)?.name,
      nullable: !column.notNull,
    };
  }

  return {
    type,
    title: column.name,
    ...(defaultValue === undefined ? {} : { default: defaultValue }),
    description,
    $bitiforms,
  };
}

const tableCache = new Map<
  string,
  Awaited<ReturnType<typeof readTables>>['tables'][0]
>();

function toJsonSchema(
  table: Table,
  tableId: (table: Table) => string,
  identityColumns: Set<string>,
) {
  const required = [];
  const properties: Record<string, any> = {};

  for (const column of table.columns) {
    const columnId = `${table.schema.name}\0${table.name}\0${column.name}`;
    if (column.isGenerated || identityColumns.has(columnId)) {
      continue;
    }
    properties[column.name] = toJsonSchemaProperty(column, tableId);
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

/**
 * pg-structure runs its queries in parallel on one client, which pg 9 removes.
 * A pool with one connection runs them one at a time instead.
 */
async function readDatabase(connectionString: string | undefined) {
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
    return {
      structure: await pgStructure(
        client as unknown as Parameters<typeof pgStructure>[0],
      ),
      identityRows: await postgres.all<{
        table_schema: string;
        table_name: string;
        column_name: string;
      }>(sql`
        SELECT table_schema, table_name, column_name
        FROM information_schema.columns
        WHERE is_identity = 'YES'
      `),
    };
  } finally {
    await postgres.end();
  }
}

export async function readTables(connectionString = readEnv('POSTGRES_URL')) {
  const { structure, identityRows } = await readDatabase(connectionString);

  const identityColumns = new Set(
    identityRows.map(
      (row) => `${row.table_schema}\0${row.table_name}\0${row.column_name}`,
    ),
  );
  const tableId = (table: Table) => `${table.schema.name}.${table.name}`;

  const toMetadata = (column: Column) => ({
    type: getPrimitiveType(column.type.name),
    displayType: getDisplayType(column.type.name),
    dbType: column.type.name,
    hasDefault: column.default != null || column.isSerial,
    isGenerated: column.isGenerated,
    isIdentity: identityColumns.has(
      `${column.table!.schema.name}\0${column.table!.name}\0${column.name}`,
    ),
    nullable: !column.notNull,
    foreignKeys: column.foreignKeys
      .filter(
        (fk) => fk.columns.length === 1 && fk.referencedColumns.length === 1,
      )
      .mapToArray((fk) => ({
        table: fk.referencedTable.name,
        tableId: tableId(fk.referencedTable),
        column: fk.referencedColumns.at(0)!.name,
      })),
  });

  const toBelongsTo = (table: Table) => {
    return table.foreignKeys
      .filter(
        (fk) => fk.columns.length === 1 && fk.referencedColumns.length === 1,
      )
      .mapToArray((fk) => {
        const foreignKey = fk.columns.at(0)!.name;
        const referencedTable = fk.referencedTable;
        const belongsToTableColumns = referencedTable.columns.mapToArray(
          (c) => c.name,
        );
        return {
          foreignKey,
          belongsToTable: referencedTable.name,
          belongsToTableId: tableId(referencedTable),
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
      tableId: tableId(table),
      schemaName: table.schema.name,
      tableName: table.name,
      primaryKey:
        primaryKeyColumns.length === 1 ? primaryKeyColumns.at(0)! : null,
      belongsTo,
      columnNames: columnsArray.map((column) => column.name),
      relatedColumnNames: belongsTo.flatMap((b) => b.includeColumnNames),
      columnMetadata: Object.fromEntries(
        columnsArray.map((column) => [column.name, toMetadata(column)]),
      ),
      schema: toJsonSchema(table, tableId, identityColumns),
    });
  }

  const cachePrefix = `${connectionString}\0`;
  for (const key of tableCache.keys()) {
    if (key.startsWith(cachePrefix)) {
      tableCache.delete(key);
    }
  }
  for (const table of tables) {
    tableCache.set(`${cachePrefix}${table.tableId}`, table);
    if (table.schemaName === 'public') {
      // Preserve the original unqualified API identifier for public tables.
      tableCache.set(`${cachePrefix}${table.tableName}`, table);
    }
  }

  return {
    databaseName: new URL(connectionString!).pathname.slice(1),
    tables,
  };
}
