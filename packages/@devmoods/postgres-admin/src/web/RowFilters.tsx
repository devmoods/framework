import { Button, Modal } from '@devmoods/ui';
import { useState } from 'react';
import { IoIosAddCircleOutline } from 'react-icons/io';
import { useNavigate } from 'react-router';

import { describeRowFilter } from './filterTexts.js';
import { LazyForm } from './LazyForm.js';

import { toFilterParams } from '../rowFilters.js';
import { type TableDefinition } from '../types.js';

export interface RowFiltersProps {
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
          <LazyForm>
            {({ AddFilterForm }) => (
              <AddFilterForm
                table={table}
                filters={filters}
                search={search}
                onAdd={(next) => {
                  setIsAdding(false);
                  setFilters(next);
                }}
              />
            )}
          </LazyForm>
        </Modal>
      )}
    </section>
  );
}
