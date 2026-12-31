import {
  Badge,
  Button,
  createTableSorting,
  PaginationControls,
  requiredProp,
  SearchInput,
  Stack,
  Table,
  TableContainer,
  useBoolean,
  useSorting,
  useThrottle,
} from '@devmoods/ui';
import { memo, useEffect, useMemo, useState, type ReactNode } from 'react';
import { IoIosAddCircleOutline } from 'react-icons/io';
import { IoSettingsOutline } from 'react-icons/io5';
import {
  Link,
  Route,
  Routes,
  useLocation,
  useParams,
  useSearchParams,
} from 'react-router';

import { RowEditorModal, TableConfigEditorModal } from './EditorModals.js';
import {
  formatDateTime,
  formatLimitedCount,
  formatRecordLabel,
  formatRowCount,
  getPagedTotal,
} from './labels.js';
import {
  useDatabase,
  useDeleteTableRowMutation,
  useMatchingRowCount,
  useTableRows,
} from './queries.js';
import { RowFilters } from './RowFilters.js';
import {
  defaultConfig,
  useSetTableConfig,
  useTableConfig,
  type TableConfig,
} from './state.js';

import {
  MIN_SEARCH_LENGTH,
  type TableDefinition,
  type UnknownTableRow,
} from '../types.js';

const renderPre = (value: unknown) => {
  const text = JSON.stringify(value);
  return (
    <pre className="table-cell-pre" title={text}>
      {text}
    </pre>
  );
};

type ColumnConfig = TableConfig['columns'][string];

function renderDisplayType(
  columnName: string,
  row: UnknownTableRow,
  columnConfig: ColumnConfig,
) {
  const value = row[columnName];
  switch (columnConfig.displayType) {
    case 'format-string': {
      return formatRecordLabel(columnConfig.valueTemplate || '', row);
    }
    case 'yes-no': {
      return value ? 'Yes' : 'No';
    }
    case 'datetime': {
      if (typeof value !== 'string') {
        return renderPre(value);
      }
      return formatDateTime(value);
    }
    case 'duration':
      return renderPre(value);
    case 'date': {
      if (typeof value !== 'string') {
        return renderPre(value);
      }
      return value;
    }
    case 'number': {
      return String(value);
    }
    case 'string': {
      return String(value);
    }
    default:
      return renderPre(value);
  }
}

function renderColumnValue(
  columnName: string,
  row: UnknownTableRow,
  table: TableDefinition,
  columnConfig: ColumnConfig,
): ReactNode {
  const rowValue = row[columnName];
  if (rowValue === null) {
    return <Badge className="null-badge">NULL</Badge>;
  }

  const metadata = table.columnMetadata[columnName] || undefined;

  if (metadata && metadata.foreignKeys.length > 0) {
    const fk = metadata.foreignKeys.at(0)!;
    const foreignPk = rowValue;
    return (
      <Link
        to={`/${encodeURIComponent(fk.tableId)}/edit/${encodeURIComponent(String(foreignPk))}`}
      >
        <Badge>{renderDisplayType(columnName, row, columnConfig)}</Badge>
      </Link>
    );
  }

  return renderDisplayType(columnName, row, columnConfig);
}

const tableSorting = createTableSorting<UnknownTableRow>({
  multi: true,
});

export function TableRowsPage() {
  const { tableId = requiredProp() } = useParams();
  const [searchParams] = useSearchParams();
  const { data: database } = useDatabase();
  const table = database?.tables[tableId];
  const filters = [...new Set(searchParams.getAll('filter'))];

  if (!table) {
    return null;
  }

  return (
    <TableDetailsInner
      key={JSON.stringify([tableId, filters])}
      table={table}
      filters={filters}
      rowCount={database.rowCounts[tableId]}
      rowCountEstimated={database.estimatedRowCounts.has(tableId)}
    />
  );
}

function TableDetailsInner({
  table,
  filters,
  rowCount,
  rowCountEstimated,
}: {
  table: TableDefinition;
  filters: string[];
  rowCount: number;
  rowCountEstimated: boolean;
}) {
  const state = useTableConfig()[table.tableId] ?? defaultConfig;
  const { search: locationSearch, state: locationState } = useLocation();
  const setTableState = useSetTableConfig();

  // The saved page and search are for the whole table, and could hide the rows
  // of a filter. `RowFilters` sends the search that the user sees.
  const hasFilters = filters.length > 0;
  const [filteredView, setFilteredView] = useState({
    page: 1,
    search: (locationState as { search?: string } | null)?.search ?? '',
  });
  const { page, search } = hasFilters ? filteredView : state;

  const setView = (view: { page: number; search?: string }) => {
    if (hasFilters) {
      setFilteredView((current) => ({ ...current, ...view }));
    } else {
      setTableState(table.tableId, view);
    }
  };

  const throttledSearch = useThrottle(search, 500);
  const { sortColumns, getThProps } = useSorting(tableSorting, {
    initialSortingColumns: state.sortBy,
  });

  useEffect(() => {
    setTableState(table.tableId, { sortBy: sortColumns });
  }, [sortColumns, table.tableId, setTableState]);

  const { data: rows } = useTableRows(table.tableId, {
    page,
    limit: state.limit,
    order: sortColumns,
    search: throttledSearch,
    filters,
  });

  // Without these, the list has all rows, and they are counted already.
  const isMatching = hasFilters || throttledSearch.length >= MIN_SEARCH_LENGTH;
  const { data: matchingCount } = useMatchingRowCount(
    table.tableId,
    filters,
    throttledSearch,
    { enabled: isMatching },
  );
  const matchingTotal = getPagedTotal(
    matchingCount ?? {
      // Until the count is here, or if it fails.
      count: state.limit * (page - 1) + rows.length,
      isLimited: rows.length === state.limit,
    },
    { page, limit: state.limit },
  );

  // Keep row props stable when a keystroke changes only the saved search.
  const visibleColumns = useMemo(
    () => Object.entries(state.columns).filter(([, column]) => column.visible),
    [state.columns],
  );

  if (!table) {
    return null;
  }

  return (
    <main data-detail-view>
      <Stack horizontal justifyContent="space-between" alignItems="center">
        <Stack
          horizontal
          alignItems="center"
          className="dmk-margin-bottom-l"
          spacing="xs"
        >
          <div>
            <h1 className="dmk-text-title2">{state.displayName}</h1>
            <div className="dmk-text-subhead dmk-text-muted dmk-margin-top-xs tabular-nums">
              {!isMatching
                ? formatRowCount(rowCount, rowCountEstimated)
                : matchingCount && formatLimitedCount(matchingCount)}
            </div>
          </div>

          <Button
            as={Link}
            to={{ pathname: 'config', search: locationSearch }}
            variant="text"
            size="s"
            aria-label="Table display settings"
          >
            <IoSettingsOutline />
          </Button>
        </Stack>
        <Button
          as={Link}
          to={{ pathname: 'new', search: locationSearch }}
          variant="outlined"
          size="s"
        >
          <IoIosAddCircleOutline className="dmk-margin-right-xs" /> Insert row
        </Button>
      </Stack>

      <RowFilters table={table} filters={filters} search={search} />

      <div className="dmk-margin-bottom-l">
        <SearchInput
          value={search}
          onChange={(e) => setView({ search: e.currentTarget.value, page: 1 })}
        />
      </div>

      <TableContainer className="database-table-browser">
        <Table
          renderHeaderRow={() => (
            <tr>
              {visibleColumns.map(([columnName, column]) => (
                <th
                  key={columnName}
                  {...getThProps(columnName, column.displayName)}
                />
              ))}
              <th style={{ width: 200 }} />
            </tr>
          )}
          renderRow={(row) => (
            <TableRow
              key={String(
                table.primaryKey ? row[table.primaryKey] : JSON.stringify(row),
              )}
              table={table}
              row={row}
              visibleColumns={visibleColumns}
              locationSearch={locationSearch}
            />
          )}
          items={rows}
        />
      </TableContainer>

      <TableDetailsInnerFooter
        limit={state.limit}
        page={page}
        onPageChange={(value) => setView({ page: value })}
        total={isMatching ? matchingTotal : rowCount}
        table={table}
      />
    </main>
  );
}

export const TableDetailsInnerFooter = memo(function TableDetailsInnerFooter({
  limit,
  page,
  onPageChange,
  total,
  table,
}: {
  limit: number;
  page: number;
  onPageChange: (page: number) => void;
  total: number;
  table: TableDefinition;
}) {
  const setTableState = useSetTableConfig();
  return (
    <>
      <div className="dmk-margin-top-l">
        <PaginationControls
          limit={limit}
          onLimitChange={(v) => setTableState(table.tableId, { limit: v })}
          page={page}
          onPageChange={onPageChange}
          total={total}
          limits={[10, 50, 100, 500]}
        />
      </div>

      <Routes>
        <Route path="new" element={<RowEditorModal table={table} />} />
        <Route
          path="config"
          element={<TableConfigEditorModal table={table} />}
        />
        <Route path="edit/:pk" element={<RowEditorModal table={table} />} />
      </Routes>
    </>
  );
});

const TableRow = memo(function TableRow({
  table,
  row,
  visibleColumns,
  locationSearch,
}: {
  table: TableDefinition;
  row: UnknownTableRow;
  visibleColumns: [string, ColumnConfig][];
  locationSearch: string;
}) {
  const deleteMutation = useDeleteTableRowMutation(table.tableId);
  const confirm = useBoolean();
  const primaryKey = table.primaryKey;
  const primaryKeyValue = primaryKey ? row[primaryKey] : null;

  const handleDelete = () => {
    if (primaryKeyValue == null) {
      return;
    }
    if (confirm.value) {
      deleteMutation.mutate(String(primaryKeyValue));
    } else {
      confirm.enable();
      setTimeout(() => confirm.disable(), 3000);
    }
  };

  return (
    <tr>
      {visibleColumns.map(([columnName, column]) => (
        <td key={columnName}>
          {renderColumnValue(columnName, row, table, column)}
        </td>
      ))}
      <td>
        {primaryKeyValue != null && (
          <>
            <Button
              as={Link}
              size="s"
              variant="text"
              to={{
                pathname: `edit/${encodeURIComponent(String(primaryKeyValue))}`,
                search: locationSearch,
              }}
            >
              Edit
            </Button>
            <Button
              size="s"
              variant="text"
              intent="danger"
              disabled={deleteMutation.isPending}
              onClick={handleDelete}
            >
              {confirm.value ? 'Sure?' : 'Delete'}
            </Button>
          </>
        )}
      </td>
    </tr>
  );
});
