import { type FormBaseSchema } from '@devmoods/forms';

import { formatDateTime } from './labels.js';

import {
  type FilterOperator,
  getValueOperators,
  isNullOperator,
  parseRowFilter,
} from '../rowFilters.js';
import { type TableDefinition } from '../types.js';

type FilterTable = Pick<TableDefinition, 'columnMetadata' | 'schema'>;

const operatorTexts: Record<FilterOperator, string> = {
  is: 'is',
  not: 'is not',
  contains: 'contains',
  lt: 'is less than',
  lte: 'is at most',
  gt: 'is more than',
  gte: 'is at least',
  null: 'is NULL',
  'not-null': 'is not NULL',
};

const timeOperatorTexts: Partial<Record<FilterOperator, string>> = {
  lt: 'is before',
  gte: 'is from',
};

export function getOperatorText(
  table: FilterTable,
  column: string,
  operator: FilterOperator,
) {
  const { displayType } = table.columnMetadata[column] ?? {};
  const isTime = displayType === 'date' || displayType === 'datetime';

  return (isTime && timeOperatorTexts[operator]) || operatorTexts[operator];
}

/** The operators to pick from for the column. */
export function getOperators(
  table: FilterTable,
  column: string,
): FilterOperator[] {
  return [
    ...getValueOperators(table, column),
    ...(table.columnMetadata[column].nullable
      ? (['null', 'not-null'] as const)
      : []),
  ];
}

/** The parts of a filter in the URL, to show it. `null` if it is no filter. */
export function describeRowFilter(table: FilterTable, text: string) {
  const filter = parseRowFilter(text);

  if (!filter) {
    return null;
  }

  const { column, operator, value } = filter;
  const isTime = table.columnMetadata[column]?.displayType === 'datetime';

  return {
    column,
    operator: getOperatorText(table, column, operator),
    value: value && isTime ? formatDateTime(value) : value,
  };
}

const valueWidgets = [
  'ForeignKeyWidget',
  'ChoiceWidget',
  'DateColumnWidget',
  'DateTimeWidget',
];

/**
 * The form for the value of a filter. It has the field of the row form when
 * that helps to pick a value, and else a text field.
 */
export function getValueSchema(
  table: FilterTable,
  column: string,
  operator: FilterOperator,
): FormBaseSchema {
  if (isNullOperator(operator)) {
    return { type: 'object', properties: {} } as FormBaseSchema;
  }

  const property = table.schema.properties[column];
  const xForm = property?.['x-form'] as
    | { widget: string; widgetProps?: object }
    | undefined;
  let field: Record<string, unknown> = { type: 'string' };

  if (table.columnMetadata[column].dbType === 'boolean') {
    field = {
      type: 'string',
      enum: ['true', 'false'],
      'x-form': { widget: 'ChoiceWidget' },
    };
  } else if (
    operator !== 'contains' &&
    xForm &&
    valueWidgets.includes(xForm.widget)
  ) {
    field = {
      type: property.type,
      enum: property.enum,
      'x-form': {
        widget: xForm.widget,
        widgetProps: { ...xForm.widgetProps, nullable: false },
      },
    };
  }

  return {
    type: 'object',
    properties: { value: { ...field, title: 'Value' } },
    required: ['value'],
  } as FormBaseSchema;
}
