import { getFieldErrors, hasErrors } from '@devmoods/forms';

import {
  type TableDefinition,
  type TableSchema,
  type UnknownTableRow,
} from '../types.js';

const isEmptyFormValue = (value: unknown) =>
  value == null || value === '' || (Array.isArray(value) && value.length === 0);

/** The form makes NULL an empty text or list, also in a list. */
function isSameFormValue(value: unknown, current: unknown): boolean {
  if (isEmptyFormValue(value) && isEmptyFormValue(current)) {
    return true;
  }

  if (Array.isArray(value) && Array.isArray(current)) {
    return (
      value.length === current.length &&
      value.every((item, index) => isSameFormValue(item, current[index]))
    );
  }

  return value === current;
}

/**
 * The values to save. For a new row (`current` is null), empty fields are left
 * to the default of the column, or NULL. For a row that exists, only the
 * changed fields are saved, so the form can not change the other ones.
 */
export function prepareRowValues(
  table: Pick<TableDefinition, 'columnMetadata'>,
  values: UnknownTableRow,
  current: UnknownTableRow | null,
): UnknownTableRow {
  const prepared: UnknownTableRow = {};

  for (const [column, value] of Object.entries(values)) {
    const metadata = table.columnMetadata[column];

    if (!metadata || metadata.isGenerated || metadata.isIdentity) {
      continue;
    }

    const isUntouched = current
      ? isSameFormValue(value, current[column])
      : isEmptyFormValue(value) && (metadata.hasDefault || metadata.nullable);
    const toColumnValue = (item: unknown) =>
      item === '' && !metadata.allowsEmptyText ? null : item;

    if (!isUntouched) {
      prepared[column] = Array.isArray(value)
        ? value.map(toColumnValue)
        : toColumnValue(value);
    }
  }

  return prepared;
}

/**
 * If a changed field has an error. An old value that the form finds invalid
 * does not stop a change of another field, as it is not saved.
 */
export function hasInvalidChange(changes: UnknownTableRow, errors: object) {
  return Object.keys(changes).some((column) =>
    hasErrors(getFieldErrors(errors, column)),
  );
}

/**
 * The schema of the form. The defaults are only for a new row: in a row that
 * exists, the form would show them for NULL, and a NOT NULL column with a
 * default can not be empty.
 */
export function getFormSchema(
  table: Pick<TableDefinition, 'columnMetadata' | 'schema'>,
  creating: boolean,
): TableSchema {
  if (creating) {
    return table.schema;
  }

  const properties = Object.entries(table.schema.properties).map(
    ([column, { default: _default, ...property }]) =>
      [column, property] as const,
  );
  const required = properties
    .map(([column]) => column)
    .filter((column) => {
      const { nullable, isArray, allowsEmptyText } =
        table.columnMetadata[column];
      return !nullable && !isArray && !allowsEmptyText;
    });

  return {
    ...table.schema,
    properties: Object.fromEntries(properties),
    required: [...new Set([...table.schema.required, ...required])],
  };
}
