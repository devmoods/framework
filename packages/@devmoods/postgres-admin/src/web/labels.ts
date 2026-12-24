import { formatISO, isValid } from 'date-fns';

import {
  type LimitedCount,
  type TableDefinition,
  type UnknownTableRow,
} from '../types.js';

const placeholders = /\{\{\s*([^{}]+?)\s*\}\}/g;

/** The label of a table until the user sets one in the table settings. */
export function getDefaultRecordLabel(
  table: Pick<TableDefinition, 'columnMetadata' | 'primaryKey'>,
): string {
  const column =
    ['name', 'title', 'slug', 'email'].find((name) => {
      const metadata = table.columnMetadata[name];
      return metadata?.displayType === 'string' && !metadata.isArray;
    }) ?? table.primaryKey;

  return column == null ? '' : `{{ ${column} }}`;
}

/** The columns of the table that the label shows. */
export function getLabelColumns(
  template: string,
  table: Pick<TableDefinition, 'columnNames'>,
): string[] {
  const names = new Set(
    Array.from(template.matchAll(placeholders), ([, name]) => name),
  );
  return table.columnNames.filter((name) => names.has(name));
}

export function formatRecordLabel(
  template: string,
  values: UnknownTableRow,
): string {
  return template.replace(placeholders, (match, variableName: string) => {
    const key = variableName.trim();
    if (!Object.prototype.hasOwnProperty.call(values, key)) {
      return match;
    }
    const value = values[key];
    return value == null ? '' : String(value);
  });
}

/**
 * A `timestamptz` in the time zone of the browser. A `timestamp` has no time
 * zone, so it is shown as it is, like 'infinity' and years Date can not read.
 */
export function formatDateTime(value: string): string {
  const hasTimeZone = /T[\d:.]+(?:Z|[+-][\d:]+)$/.test(value);
  const date = new Date(value);
  return hasTimeZone && isValid(date) ? formatISO(date) : value;
}

/** "1 row", "12 rows", or "~120000 rows" for the planner's estimate. */
export function formatRowCount(count: number, estimated = false): string {
  const prefix = estimated ? '~' : '';
  return count === 1 && !estimated ? '1 row' : `${prefix}${count} rows`;
}

/** "12 rows", or "10000+ rows" when the count stopped at the limit. */
export function formatLimitedCount({ count, isLimited }: LimitedCount): string {
  return isLimited ? `${count}+ rows` : formatRowCount(count);
}

/**
 * The total for the page controls. They stop at the last page of the total, so
 * past a limited count there is always one page more.
 */
export function getPagedTotal(
  rows: LimitedCount,
  { page, limit }: { page: number; limit: number },
): number {
  return rows.isLimited ? Math.max(rows.count, page * limit + 1) : rows.count;
}
