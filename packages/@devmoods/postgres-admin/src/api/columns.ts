import {
  joinStatements,
  sql,
  type SqlStatement,
} from '@devmoods/express-extras';

import { type TableColumnMetadata, type TableDefinition } from '../types.js';

const dateTypes = new Set([
  'date',
  'timestamp without time zone',
  'timestamp with time zone',
]);

/** The name of the table in a query that uses `selectColumns()`. */
export const sourceTable = sql.identifier('__source');

export function sourceColumn(name: string) {
  return sql`${sourceTable}.${sql.identifier(name)}`;
}

/**
 * `date` and `timestamp` as ISO text. pg makes them a Date at the time in the
 * time zone of the server, and as JSON a date can then be the day before.
 */
export function selectValue(
  { dbType }: Pick<TableColumnMetadata, 'dbType'>,
  column: SqlStatement,
) {
  return dateTypes.has(dbType) ? sql`to_json(${column})` : column;
}

/**
 * The value as the form shows it, in a format that Postgres reads back. All
 * but numbers and booleans are text, as JSON.parse() in the browser changes
 * big numbers in `jsonb`, and pg makes an `interval` or `bytea` an object.
 */
function selectFormValue(metadata: TableColumnMetadata, column: SqlStatement) {
  // The same as in the options of the picker, so it finds the current one.
  if (metadata.foreignKeys.length > 0) {
    return selectValue(metadata, column);
  }

  if (dateTypes.has(metadata.dbType) || metadata.type !== 'string') {
    return sql`to_json(${column})`;
  }

  if (metadata.isArray) {
    return sql`${column}::text[]`;
  }

  return metadata.dbType === 'jsonb'
    ? sql`jsonb_pretty(to_jsonb(${column}))`
    : sql`${column}::text`;
}

/**
 * All columns of the table, which must be named `sourceTable` in the query.
 * A converted column comes after the one in `*`: pg keeps the last value when
 * two columns have the same name.
 */
export function selectColumns(
  table: Pick<TableDefinition, 'columnNames' | 'columnMetadata'>,
  { forForm = false } = {},
) {
  const columns = [sql`${sourceTable}.*`];

  for (const name of table.columnNames) {
    const metadata = table.columnMetadata[name];
    const column = sourceColumn(name);
    const value = forForm
      ? selectFormValue(metadata, column)
      : selectValue(metadata, column);

    if (value !== column) {
      columns.push(sql`${value} AS ${sql.identifier(name)}`);
    }
  }

  return joinStatements(columns, ', ');
}
