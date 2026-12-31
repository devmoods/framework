import { LoadError, Text } from '@devmoods/ui';
import { Link } from 'react-router';

import { formatLimitedCount } from './labels.js';
import { type Database, type useRowReferences } from './queries.js';
import { useTableConfig } from './state.js';

import { formatRowFilter, toFilterParams } from '../rowFilters.js';
import { type RowReference } from '../types.js';

const deleteTexts: Record<RowReference['onDelete'], string> = {
  stop: 'stop a delete of this row',
  delete: 'deleted with this row',
  'set-null': 'set to NULL when this row is deleted',
  'set-default': 'set to the default when this row is deleted',
};

interface RowReferencesProps {
  tables: Database['tables'];
  query: Pick<
    ReturnType<typeof useRowReferences>,
    'data' | 'errorUpdateCount' | 'isFetching' | 'refetch'
  >;
}

/** Links to the rows in other tables that point to the row. */
export function RowReferences({ tables, query }: RowReferencesProps) {
  const tableConfig = useTableConfig();
  const { data, errorUpdateCount, isFetching, refetch } = query;
  // `isError` is false while a new try runs, and the button would go away.
  const hasFailed = !data && errorUpdateCount > 0;

  // A table that is newer than the page has no list to link to.
  const references = data?.filter(
    ({ tableId, rows }) => tableId in tables && rows?.count !== 0,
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
