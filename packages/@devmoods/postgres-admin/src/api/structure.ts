import { createPostgres, NotFound, readEnv } from '@devmoods/express-extras';
import {
  type Column,
  type Domain,
  type EnumType,
  type ForeignKey,
  type Table,
} from 'pg-structure';
import { pgStructure } from 'pg-structure/dist/main.js';

import { checkChoicesByColumn } from './checkChoices.js';

import {
  type DisplayType,
  type TableColumnMetadata,
  type TableDefinition,
  type TableSchema,
} from '../types.js';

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

/** The type of the column, and for a domain the type under it. */
function getColumnType(column: Column) {
  let type = column.type;
  let isArray = column.arrayDimension > 0;

  while ('type' in type) {
    const domain = type as Domain;
    isArray ||= domain.arrayDimension > 0;
    type = domain.type;
  }

  return { type, name: type.name, isArray };
}

const textTypes = new Set([
  'text',
  'character varying',
  'character',
  'citext',
  'name',
]);

/**
 * The values the column can have, for an enum or a `check (x in (...))`.
 * With '' as a value there are none: the form can not show it, as an empty
 * field is no choice.
 */
function getChoices(table: Table) {
  const choices = checkChoicesByColumn(table);

  for (const column of table.columns) {
    const { type } = getColumnType(column);
    if ('values' in type) {
      choices.set(column.name, (type as EnumType).values);
    }
    if (choices.get(column.name)?.includes('')) {
      choices.delete(column.name);
    }
  }

  return choices;
}

// column.indexes scans the table's indexes for each column. pg-structure
// gives each schema read new Table objects.
const uniqueIndexColumns = new WeakMap<Table, Set<string>>();

function hasUniqueIndex(column: Column) {
  const table = column.table!;
  let names = uniqueIndexColumns.get(table);
  if (!names) {
    names = new Set<string>();

    for (const index of table.indexes) {
      if (!index.isUnique) {
        continue;
      }

      for (const { name } of index.columns) {
        names.add(name);
      }
    }

    uniqueIndexColumns.set(table, names);
  }

  return names.has(column.name);
}

/** An index entry has a size limit, so a unique text is a key or a name. */
function isLongText(column: Column) {
  const { name } = getColumnType(column);

  return (
    (name === 'text' || name === 'character varying') &&
    (column.length ?? Infinity) > 255 &&
    !hasUniqueIndex(column)
  );
}

/**
 * If '' is a value of the column or its items. Not for a unique text that can
 * be NULL: two rows can not both have '', but they can both have NULL.
 */
function allowsEmptyText(
  column: Column,
  isForeignKey: boolean,
  hasChoices: boolean,
) {
  const { name, isArray } = getColumnType(column);
  const isOptionalKey = !isArray && !column.notNull && hasUniqueIndex(column);

  return textTypes.has(name) && !isForeignKey && !isOptionalKey && !hasChoices;
}

function getDefault(column: Column): unknown {
  const value = column.default;
  if (typeof value !== 'string') {
    return value;
  }

  if (value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1).replaceAll("''", "'");
  }

  const { name } = getColumnType(column);

  if (name === 'boolean') {
    if (value === 'true') {
      return true;
    }
    if (value === 'false') {
      return false;
    }
  }

  if (/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(value)) {
    return getPrimitiveType(name) === 'number' ? Number(value) : value;
  }

  // Expressions must be evaluated by PostgreSQL, not copied into the form.
  return undefined;
}

/** The field for one value of the column, so for an array one item. */
function toFieldSchema(column: Column, choices: string[] | undefined) {
  const { name, isArray } = getColumnType(column);
  const type = getPrimitiveType(name);

  if (choices) {
    return {
      type,
      enum: choices,
      'x-form': {
        widget: 'ChoiceWidget',
        widgetProps: { nullable: !column.notNull },
      },
    };
  }

  switch (name) {
    case 'date':
      return { type, 'x-form': { widget: 'DateColumnWidget' } };
    case 'timestamp without time zone':
    case 'timestamp with time zone':
      return {
        type,
        'x-form': {
          widget: 'DateTimeWidget',
          widgetProps: { hasTimeZone: name === 'timestamp with time zone' },
        },
      };
    case 'json':
    case 'jsonb':
      return {
        type,
        format: 'json',
        'x-form': {
          widget: 'JsonWidget',
          errorMessages: { 'errors.invalidFormat.json': 'errors.json.invalid' },
        },
      };
    default:
      return !isArray && isLongText(column)
        ? { type, 'x-form': { widget: 'LongTextWidget' } }
        : { type };
  }
}

function toJsonSchemaProperty(
  column: Column,
  tableId: (table: Table) => string,
  foreignKey: ForeignKey | undefined,
  choices: string[] | undefined,
) {
  const defaultValue = getDefault(column);
  const { name, isArray } = getColumnType(column);
  const description = column.comment;

  if (isArray) {
    return {
      type: 'array',
      title: column.name,
      items: toFieldSchema(column, choices),
      description,
    };
  }

  const fieldSchema = foreignKey
    ? {
        type: getPrimitiveType(name),
        'x-form': {
          widget: 'ForeignKeyWidget',
          widgetProps: {
            foreignTable: tableId(foreignKey.referencedTable),
            foreignColumn: foreignKey.referencedColumns.at(0)?.name,
            nullable: !column.notNull,
          },
        },
      }
    : toFieldSchema(column, choices);

  return {
    ...fieldSchema,
    title: column.name,
    ...(defaultValue === undefined ? {} : { default: defaultValue }),
    description,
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
  keysByColumn: Map<string, ForeignKey[]>,
  choices: Map<string, string[]>,
): TableSchema {
  const required: string[] = [];
  const properties: TableSchema['properties'] = {};

  for (const column of table.columns) {
    const columnId = `${table.schema.name}\0${table.name}\0${column.name}`;
    if (column.isGenerated || identityColumns.has(columnId)) {
      continue;
    }
    properties[column.name] = toJsonSchemaProperty(
      column,
      tableId,
      keysByColumn.get(column.name)?.[0],
      choices.get(column.name),
    );
    if (column.notNull && !column.isSerial && column.default == null) {
      required.push(column.name);
    }
  }
  return {
    type: 'object',
    properties,
    required,
  };
}

type Postgres = ReturnType<typeof createPostgres>;

export async function getTable(
  tableId: string,
  connectionString = readEnv('POSTGRES_URL'),
  postgres?: Postgres,
) {
  const cacheKey = `${connectionString}\0${tableId}`;
  if (!tableCache.has(cacheKey)) {
    await readTables(connectionString, postgres);
  }

  const value = tableCache.get(cacheKey);

  if (value == null) {
    throw NotFound();
  }

  return value;
}

/** The last started `readTables()` that still runs, by connection string. */
const runningReads = new Map<string, Promise<unknown>>();

/**
 * `getTable()` with the tables as they are now. Waits for the `readTables()`
 * that runs already, if there is one, or else reads the tables again.
 */
export async function getFreshTable(
  tableId: string,
  connectionString = readEnv('POSTGRES_URL'),
  postgres?: Postgres,
) {
  await (runningReads.get(connectionString!) ??
    readTables(connectionString, postgres));

  return getTable(tableId, connectionString, postgres);
}

/**
 * pg-structure runs its queries in parallel on one client, which pg 9 removes.
 * Passing `pool.query` checks out a client per query instead, and reuses the
 * caller's pool when given one.
 */
async function readDatabase(
  connectionString: string | undefined,
  postgres?: Postgres,
) {
  const ownPostgres = postgres
    ? undefined
    : createPostgres({
        url: connectionString,
        max: 1,
        printSql: false,
      });
  const pool = (postgres ?? ownPostgres!).getCurrentPool();
  const client = {
    connect: async () => {},
    query: pool.query.bind(pool),
    // pg-structure does not wait for this, so ownPostgres is ended below.
    end: async () => {},
  };
  try {
    const [structure, identityResult] = await Promise.all([
      pgStructure(client as unknown as Parameters<typeof pgStructure>[0]),
      pool.query<{
        table_schema: string;
        table_name: string;
        column_name: string;
      }>(`
        SELECT table_schema, table_name, column_name
        FROM information_schema.columns
        WHERE is_identity = 'YES'
      `),
    ]);
    return {
      structure,
      identityRows: identityResult.rows,
    };
  } finally {
    await ownPostgres?.end();
  }
}

// pg-structure filters the table's constraints for each column.foreignKeys.
// Keep the order of the keys, including composite ones, for the form.
function groupForeignKeys(keys: readonly ForeignKey[]) {
  const byColumn = new Map<string, ForeignKey[]>();

  for (const key of keys) {
    for (const column of key.columns) {
      const group = byColumn.get(column.name);
      if (group) {
        group.push(key);
      } else {
        byColumn.set(column.name, [key]);
      }
    }
  }

  return byColumn;
}

function isSingleColumn(key: ForeignKey) {
  return key.columns.length === 1 && key.referencedColumns.length === 1;
}

export function getDatabaseName(connectionString: string) {
  return new URL(connectionString).pathname.slice(1);
}

export async function readTables(
  connectionString = readEnv('POSTGRES_URL'),
  postgres?: Postgres,
) {
  const read = readAndCacheTables(connectionString, postgres);
  runningReads.set(connectionString!, read);

  try {
    return await read;
  } finally {
    if (runningReads.get(connectionString!) === read) {
      runningReads.delete(connectionString!);
    }
  }
}

async function readAndCacheTables(
  connectionString: string | undefined,
  postgres?: Postgres,
) {
  const { structure, identityRows } = await readDatabase(
    connectionString,
    postgres,
  );

  const identityColumns = new Set(
    identityRows.map(
      (row) => `${row.table_schema}\0${row.table_name}\0${row.column_name}`,
    ),
  );
  const tableId = (table: Table) => `${table.schema.name}.${table.name}`;

  const toMetadata = (
    column: Column,
    hasChoices: boolean,
    foreignKeys: ForeignKey[] = [],
  ): TableColumnMetadata => {
    const { name, isArray } = getColumnType(column);

    return {
      type: getPrimitiveType(name),
      displayType: getDisplayType(name),
      dbType: name,
      isArray,
      allowsEmptyText: allowsEmptyText(
        column,
        foreignKeys.length > 0,
        hasChoices,
      ),
      hasDefault: column.default != null || column.isSerial,
      isGenerated: column.isGenerated,
      isIdentity: identityColumns.has(
        `${column.table!.schema.name}\0${column.table!.name}\0${column.name}`,
      ),
      nullable: !column.notNull,
      foreignKeys: foreignKeys.filter(isSingleColumn).map((fk) => ({
        table: fk.referencedTable.name,
        tableId: tableId(fk.referencedTable),
        column: fk.referencedColumns.at(0)!.name,
      })),
    };
  };

  const toBelongsTo = (foreignKeys: Table['foreignKeys']) => {
    return foreignKeys.filter(isSingleColumn).mapToArray((fk) => {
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
    const foreignKeys = table.foreignKeys;
    const keysByColumn = groupForeignKeys(foreignKeys);
    const choices = getChoices(table);
    const belongsTo = toBelongsTo(foreignKeys);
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
        columnsArray.map((column) => [
          column.name,
          toMetadata(
            column,
            choices.has(column.name),
            keysByColumn.get(column.name),
          ),
        ]),
      ),
      schema: toJsonSchema(
        table,
        tableId,
        identityColumns,
        keysByColumn,
        choices,
      ),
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
    databaseName: getDatabaseName(connectionString!),
    tables,
  };
}
