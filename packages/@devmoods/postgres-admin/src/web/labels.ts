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
