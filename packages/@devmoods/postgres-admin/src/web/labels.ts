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

/** "1 row", "12 rows", or "~120000 rows" for the planner's estimate. */
export function formatRowCount(count: number, estimated = false): string {
  const prefix = estimated ? '~' : '';
  return count === 1 && !estimated ? '1 row' : `${prefix}${count} rows`;
}
