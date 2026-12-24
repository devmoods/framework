import {
  BadRequest,
  joinStatements,
  PostgresError,
  sql,
  type SqlStatement,
} from '@devmoods/express-extras';

import { sourceColumn } from './columns.js';
import { escapeLike, queryParamToArray } from './utils.js';

import {
  getValueOperators,
  isComparedAsText,
  isNullOperator,
  parseRowFilter,
  type RowFilter,
} from '../rowFilters.js';
import { MIN_SEARCH_LENGTH, type TableDefinition } from '../types.js';

function toCondition(
  table: TableDefinition,
  { column, operator, value }: RowFilter,
): SqlStatement {
  const source = sourceColumn(column);
  const compared = isComparedAsText(table, column)
    ? sql`${source}::text`
    : source;

  switch (operator) {
    case 'is':
      return sql`${compared} = ${value}`;
    // Also the rows with NULL, so `is` and `not` together give all rows.
    case 'not':
      return sql`${compared} IS DISTINCT FROM ${value}`;
    case 'contains':
      return sql`${source}::text ILIKE ${`%${escapeLike(value!)}%`}`;
    case 'lt':
      return sql`${source} < ${value}`;
    case 'lte':
      return sql`${source} <= ${value}`;
    case 'gt':
      return sql`${source} > ${value}`;
    case 'gte':
      return sql`${source} >= ${value}`;
    case 'null':
      return sql`${source} IS NULL`;
    case 'not-null':
      return sql`${source} IS NOT NULL`;
  }
}

function readFilter(table: TableDefinition, text: string): RowFilter {
  const filter = parseRowFilter(text);

  if (!filter) {
    throw BadRequest(
      `Invalid filter ${text}. Must be like name:is:Ann or name:null`,
    );
  }

  const { column, operator } = filter;

  if (!table.columnNames.includes(column)) {
    throw BadRequest(
      `Invalid filter column ${column}. Must be one of: ${table.columnNames.join(', ')}`,
    );
  }

  const operators = getValueOperators(table, column);

  if (!isNullOperator(operator) && !operators.includes(operator)) {
    throw BadRequest(
      `Invalid filter operator ${operator} for ${column}. Must be one of: ${operators.join(', ')}, null, not-null`,
    );
  }

  return filter;
}

/**
 * The conditions of the row list: each `filter`, and `search` for the rows
 * with the text in one of the columns.
 */
export function getRowConditions(
  table: TableDefinition,
  { filter, search }: { filter?: string | string[]; search?: string },
) {
  const conditions = queryParamToArray(filter).map((text) =>
    toCondition(table, readFilter(table, text)),
  );

  if (search && search.length >= MIN_SEARCH_LENGTH) {
    const matches = table.columnNames.map(
      (name) =>
        sql`${sourceColumn(name)}::text ILIKE ${`%${escapeLike(search)}%`}`,
    );
    conditions.push(sql`(${joinStatements(matches, ' OR ')})`);
  }

  return conditions;
}

/** What Postgres says when it can not read a value as the column type. */
const invalidValueCodes = new Set([
  '22003', // numeric_value_out_of_range
  '22007', // invalid_datetime_format
  '22008', // datetime_field_overflow
  '22009', // invalid_time_zone_displacement_value
  '22021', // character_not_in_repertoire
  '22023', // invalid_parameter_value, like an unknown time zone
  '22P02', // invalid_text_representation
]);

/** Runs a query with values from the URL. A value that is no number gives 400. */
export async function withValuesFromUrl<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (
      error instanceof PostgresError &&
      invalidValueCodes.has(error.code ?? '')
    ) {
      throw BadRequest(error.message, { cause: error });
    }
    throw error;
  }
}
