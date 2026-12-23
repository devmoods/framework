import { formatISO, isValid } from 'date-fns';

import { type UnknownTableRow } from '../types.js';

export function formatRecordLabel(
  template: string,
  values: UnknownTableRow,
): string {
  return template.replace(
    /\{\{\s*([^{}]+?)\s*\}\}/g,
    (match, variableName: string) => {
      const key = variableName.trim();
      if (!Object.prototype.hasOwnProperty.call(values, key)) {
        return match;
      }
      const value = values[key];
      return value == null ? '' : String(value);
    },
  );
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
