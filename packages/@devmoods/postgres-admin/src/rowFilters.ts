import { type TableDefinition } from './types.js';

export const filterOperators = [
  'is',
  'not',
  'contains',
  'lt',
  'lte',
  'gt',
  'gte',
  'null',
  'not-null',
] as const;

export type FilterOperator = (typeof filterOperators)[number];

export interface RowFilter {
  column: string;
  operator: FilterOperator;
  /** `null` for the operators `null` and `not-null`, which take no value. */
  value: string | null;
}

/** What the filters need to know about a table. */
export type FilterTable = Pick<TableDefinition, 'columnMetadata' | 'schema'>;

const numberTypes = new Set([
  'smallint',
  'integer',
  'bigint',
  'numeric',
  'real',
  'double precision',
]);

const timestampTypes = new Set([
  'timestamp without time zone',
  'timestamp with time zone',
]);

const textTypes = new Set([
  'text',
  'character varying',
  'character',
  'citext',
  'uuid',
]);

const filterPattern = new RegExp(
  `^(.+?):(${filterOperators.join('|')})(?::(.*))?$`,
  's',
);

export function isNullOperator(operator: FilterOperator) {
  return operator === 'null' || operator === 'not-null';
}

/** The filter in a URL: `status:is:cancelled` or `cancelled_at:not-null`. */
export function formatRowFilter({ column, operator, value }: RowFilter) {
  return value === null
    ? `${column}:${operator}`
    : `${column}:${operator}:${value}`;
}

/** The opposite of `formatRowFilter()`. `null` for a text that is no filter. */
export function parseRowFilter(text: string): RowFilter | null {
  const match = filterPattern.exec(text);

  if (!match) {
    return null;
  }

  const operator = match[2] as FilterOperator;
  const value = match[3] ?? null;

  return isNullOperator(operator) === (value === null)
    ? { column: match[1], operator, value }
    : null;
}

/** The filters as they are in the URL of the page and of the API. */
export function toFilterParams(filters: string[]) {
  return new URLSearchParams(filters.map((filter) => ['filter', filter]));
}

/** If the row form has a list of choices: an enum, or a `check` with a list. */
function hasChoices(table: FilterTable, column: string) {
  return table.schema.properties[column]?.enum !== undefined;
}

/** If the column is compared as text, as its type may have no `=`. */
export function isComparedAsText(table: FilterTable, column: string) {
  const { dbType, isArray, foreignKeys } = table.columnMetadata[column];

  return !(
    foreignKeys.length > 0 ||
    hasChoices(table, column) ||
    (!isArray &&
      (dbType === 'boolean' ||
        dbType === 'date' ||
        numberTypes.has(dbType) ||
        timestampTypes.has(dbType) ||
        textTypes.has(dbType)))
  );
}

/** The operators that take a value and fit the column. */
export function getValueOperators(
  table: FilterTable,
  column: string,
): FilterOperator[] {
  const { dbType, isArray, foreignKeys } = table.columnMetadata[column];

  if (isArray || dbType === 'json' || dbType === 'jsonb') {
    return ['contains'];
  }

  if (
    foreignKeys.length > 0 ||
    dbType === 'boolean' ||
    hasChoices(table, column)
  ) {
    return ['is', 'not'];
  }

  if (numberTypes.has(dbType)) {
    return ['is', 'not', 'lt', 'lte', 'gt', 'gte'];
  }

  if (dbType === 'date') {
    return ['is', 'not', 'lt', 'gte'];
  }

  // The pickers and the list do not show microseconds, so `is` finds nothing.
  if (timestampTypes.has(dbType)) {
    return ['lt', 'gte'];
  }

  return ['is', 'not', 'contains'];
}
