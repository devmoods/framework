import { type TableDefinition, type UnknownTableRow } from '../types.js';

export function prepareRowValues(
  table: Pick<TableDefinition, 'columnMetadata'>,
  values: UnknownTableRow,
  creating: boolean,
): UnknownTableRow {
  const isEmptyFormValue = (value: unknown) =>
    value == null ||
    value === '' ||
    (Array.isArray(value) && value.length === 0);

  return Object.fromEntries(
    Object.entries(values).filter(([column, value]) => {
      const metadata = table.columnMetadata[column];
      if (!metadata || metadata.isGenerated || metadata.isIdentity) {
        return false;
      }
      return !(creating && metadata.hasDefault && isEmptyFormValue(value));
    }),
  );
}
