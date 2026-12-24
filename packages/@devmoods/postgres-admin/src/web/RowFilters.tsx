import {
  Form,
  type FormBaseSchema,
  SubmissionError,
  type SubmitHandler,
} from '@devmoods/forms';
import { Button, Modal, Select, Stack } from '@devmoods/ui';
import { useState } from 'react';
import { IoIosAddCircleOutline } from 'react-icons/io';
import { useNavigate } from 'react-router';

import { getErrorText, isBadRequest } from './errorText.js';
import {
  describeRowFilter,
  getOperators,
  getOperatorText,
  getValueSchema,
} from './filterTexts.js';
import { FormRenderer } from './FormRenderer.js';
import { useCheckFilters } from './queries.js';

import {
  type FilterOperator,
  formatRowFilter,
  isNullOperator,
  toFilterParams,
} from '../rowFilters.js';
import { type TableDefinition } from '../types.js';

interface RowFiltersProps {
  table: TableDefinition;
  /** As in the URL, see `rowFilters.ts`. */
  filters: string[];
  /** The search text, which stays when the filters change. */
  search: string;
}

/** The filters of the row list, and a form to add one. */
export function RowFilters({ table, filters, search }: RowFiltersProps) {
  const navigate = useNavigate();
  const [isAdding, setIsAdding] = useState(false);

  const setFilters = (next: string[]) => {
    void navigate(
      {
        pathname: `/${encodeURIComponent(table.tableId)}`,
        search: toFilterParams(next).toString(),
      },
      { state: { search } },
    );
  };

  return (
    <section className="row-filters" aria-label="Filters">
      {filters.length > 0 && (
        <ul>
          {filters.map((filter) => {
            const parts = describeRowFilter(table, filter);

            return (
              <li key={filter}>
                {parts ? (
                  <span>
                    <code>{parts.column}</code> {parts.operator}{' '}
                    {parts.value !== null && <code>{parts.value || "''"}</code>}
                  </span>
                ) : (
                  <code>{filter}</code>
                )}
                <Button
                  variant="text"
                  size="s"
                  aria-label={`Remove filter ${filter}`}
                  onClick={() =>
                    setFilters(filters.filter((other) => other !== filter))
                  }
                >
                  Remove
                </Button>
              </li>
            );
          })}
        </ul>
      )}

      <Button variant="text" size="s" onClick={() => setIsAdding(true)}>
        <IoIosAddCircleOutline className="dmk-margin-right-xs" /> Add filter
      </Button>

      {isAdding && (
        <Modal title="Add filter" onDismiss={() => setIsAdding(false)}>
          <AddFilterForm
            table={table}
            filters={filters}
            search={search}
            onAdd={(next) => {
              setIsAdding(false);
              setFilters(next);
            }}
          />
        </Modal>
      )}
    </section>
  );
}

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
