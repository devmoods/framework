import { LoadError, Text } from '@devmoods/ui';
import { Link } from 'react-router';

import { formatLimitedCount } from './labels.js';
import { useDatabase, useRowReferences } from './queries.js';
import { useTableConfig } from './state.js';

import { formatRowFilter, toFilterParams } from '../rowFilters.js';
import { type RowReference, type TableDefinition } from '../types.js';

const deleteTexts: Record<RowReference['onDelete'], string> = {
  stop: 'stop a delete of this row',
  delete: 'deleted with this row',
  'set-null': 'set to NULL when this row is deleted',
  'set-default': 'set to the default when this row is deleted',
};

interface RowReferencesProps {
  table: TableDefinition;
  pk: string;
}

/** Links to the rows in other tables that point to the row. */
export function RowReferences({ table, pk }: RowReferencesProps) {
  const { data: database } = useDatabase();
  const canHaveReferences = Object.values(database.tables).some((other) =>
    other.belongsTo.some((b) => b.belongsToTableId === table.tableId),
  );

  return canHaveReferences ? <RowReferenceList table={table} pk={pk} /> : null;
}

function RowReferenceList({ table, pk }: RowReferencesProps) {
  const { data: database } = useDatabase();
  const tableConfig = useTableConfig();
  const { data, errorUpdateCount, isFetching, refetch } = useRowReferences(
    table.tableId,
    pk,
  );
  // `isError` is false while a new try runs, and the button would go away.
  const hasFailed = !data && errorUpdateCount > 0;

  // A table that is newer than the page has no list to link to.
  const references = data?.filter(
    ({ tableId, rows }) => tableId in database.tables && rows?.count !== 0,
  );

  return (
    <section
      className="row-references"
      aria-label="Rows that point to this row"
    >
      <h2 className="dmk-text-subhead">Rows that point to this row</h2>

      {references && references.length > 0 ? (
        <ul>
          {references.map(({ tableId, column, value, onDelete, rows }) => (
            <li key={`${tableId}.${column}`}>
              <Link
                to={{
                  pathname: `/${encodeURIComponent(tableId)}`,
                  search: toFilterParams([
                    formatRowFilter({ column, operator: 'is', value }),
                  ]).toString(),
                }}
              >
                {tableConfig[tableId]?.displayName || tableId}
              </Link>{' '}
              <Text as="span" muted className="tabular-nums">
                {rows ? formatLimitedCount(rows) : 'not counted'} in {column},{' '}
                {deleteTexts[onDelete]}
              </Text>
            </li>
          ))}
        </ul>
      ) : hasFailed ? (
        <LoadError
          size="s"
          titleAs="h3"
          title="Could not read them"
          onRetry={() => void refetch()}
          isPending={isFetching}
        />
      ) : (
        <Text muted>{references ? 'None' : 'Loading…'}</Text>
      )}
    </section>
  );
}
