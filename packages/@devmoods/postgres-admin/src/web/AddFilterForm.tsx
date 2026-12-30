import {
  Form,
  type FormBaseSchema,
  SubmissionError,
  type SubmitHandler,
} from '@devmoods/forms';
import { Select, Stack } from '@devmoods/ui';
import { useState } from 'react';

import { getErrorText, isBadRequest } from './errorText.js';
import {
  getOperators,
  getOperatorText,
  getValueSchema,
} from './filterTexts.js';
import { FormRenderer } from './FormRenderer.js';
import { useCheckFilters } from './queries.js';
import { type RowFiltersProps } from './RowFilters.js';

import {
  type FilterOperator,
  formatRowFilter,
  isNullOperator,
} from '../rowFilters.js';

export function AddFilterForm({
  table,
  filters,
  search,
  onAdd,
}: RowFiltersProps & { onAdd: (filters: string[]) => void }) {
  const checkFilters = useCheckFilters(table.tableId);
  const [column, setColumn] = useState(table.columnNames[0]);
  const [pickedOperator, setPickedOperator] = useState<FilterOperator>('is');

  const operators = getOperators(table, column);
  const operator = operators.includes(pickedOperator)
    ? pickedOperator
    : operators[0];

  const handleSubmit: SubmitHandler<FormBaseSchema> = async ({
    values,
    isValid,
  }) => {
    if (!isValid) {
      throw new SubmissionError({});
    }

    const value = isNullOperator(operator)
      ? null
      : String((values as { value: unknown }).value);
    const next = [
      ...new Set([...filters, formatRowFilter({ column, operator, value })]),
    ];

    try {
      await checkFilters(next, search);
    } catch (error) {
      // Another error can be only from the count, and the list may work.
      if (isBadRequest(error)) {
        throw new SubmissionError({ value: getErrorText(error) });
      }
    }

    onAdd(next);
  };

  return (
    <Stack>
      <Select
        label="Column"
        value={column}
        onChange={(e) => setColumn(e.currentTarget.value)}
      >
        {table.columnNames.map((name) => (
          <option key={name}>{name}</option>
        ))}
      </Select>

      <Select
        label="Condition"
        value={operator}
        onChange={(e) =>
          setPickedOperator(e.currentTarget.value as FilterOperator)
        }
      >
        {operators.map((name) => (
          <option key={name} value={name}>
            {getOperatorText(table, column, name)}
          </option>
        ))}
      </Select>

      <Form
        // The value of one column is no value of another.
        key={`${column}:${operator}`}
        schema={getValueSchema(table, column, operator)}
        name={`${table.tableId}:filter`}
        onSubmit={handleSubmit}
        render={(props) => (
          <FormRenderer {...props} submitButtonText="Add filter" />
        )}
      />
    </Stack>
  );
}
