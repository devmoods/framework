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
import { memo, useEffect, useState, type ReactNode } from 'react';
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
  useFilteredRowCount,
  useTableRows,
} from './queries.js';
import { RowEditorModal } from './RowEditorModal.js';
import { parseRowFilter, type RowFilter } from './rowFilter.js';
import {
  defaultConfig,
  useSetTableConfig,
  useTableConfig,
  type AllTablesConfig,
  type TableConfig,
} from './state.js';
import { TableConfigEditorModal } from './TableConfigEditor.js';

import { type TableDefinition, type UnknownTableRow } from '../types.js';

const renderPre = (value: unknown) => {
  const text = JSON.stringify(value);
  return (
    <pre className="table-cell-pre" title={text}>
      {text}
    </pre>
  );
};

function renderDisplayType(
  columnName: string,
  row: UnknownTableRow,
  columnConfig: TableConfig['columns'][string],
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
  tableConfig: AllTablesConfig,
): ReactNode {
  const rowValue = row[columnName];
  if (rowValue === null) {
    return <Badge className="null-badge">NULL</Badge>;
  }

  const metadata = table.columnMetadata[columnName] || undefined;
  const columnConfig = tableConfig[table.tableId].columns[columnName];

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

  return renderDisplayType(
    columnName,
    row,
    tableConfig[table.tableId].columns[columnName],
  );
}

const tableSorting = createTableSorting<UnknownTableRow>({
  multi: true,
});

export function TableRowsPage() {
  const { tableId = requiredProp() } = useParams();
  const [searchParams] = useSearchParams();
  const { data: database } = useDatabase();
  const table = database?.tables[tableId];
  const filter = parseRowFilter(searchParams);

  if (!table) {
    return null;
  }

  return (
    <TableDetailsInner
      key={JSON.stringify([tableId, filter])}
      table={table}
      filter={filter}
      rowCount={database.rowCounts[tableId]}
      rowCountEstimated={database.estimatedRowCounts.has(tableId)}
    />
  );
}

function TableDetailsInner({
  table,
  filter,
  rowCount,
  rowCountEstimated,
}: {
  table: TableDefinition;
  filter: RowFilter | null;
  rowCount: number;
  rowCountEstimated: boolean;
}) {
  const tableConfig = useTableConfig();
  const state = tableConfig[table.tableId] ?? defaultConfig;
  const { search: locationSearch } = useLocation();
  const setTableState = useSetTableConfig();

  // The saved page and search are for the whole table, and could hide the rows
  // of a filter.
  const [filteredView, setFilteredView] = useState({ page: 1, search: '' });
  const { page, search } = filter ? filteredView : state;

  const setView = (view: { page: number; search?: string }) => {
    if (filter) {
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
    filter,
  });

  const { data: filteredCount } = useFilteredRowCount(
    table.tableId,
    filter,
    throttledSearch,
  );
  const filteredTotal = filteredCount
    ? getPagedTotal(filteredCount, { page, limit: state.limit })
    : // Until the count is here, or if it fails.
      state.limit * (page - 1) + rows.length;

  const visibleColumns = Object.keys(state.columns).filter(
    (c) => state.columns[c].visible,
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
              {!filter
                ? formatRowCount(rowCount, rowCountEstimated)
                : filteredCount && formatLimitedCount(filteredCount)}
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

      {filter && (
        <div className="row-filter dmk-margin-bottom-m">
          <span>
            Only rows where <code>{filter.column}</code> is{' '}
            <code>{filter.value}</code>
          </span>
          <Button
            as={Link}
            to={`/${encodeURIComponent(table.tableId)}`}
            variant="text"
            size="s"
          >
            Remove filter
          </Button>
        </div>
      )}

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
              {visibleColumns.map((columnName) => (
                <th
                  key={columnName}
                  {...getThProps(
                    columnName,
                    state.columns[columnName].displayName,
                  )}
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
              tableConfig={tableConfig}
            />
          )}
          items={rows}
        />
      </TableContainer>

      <TableDetailsInnerFooter
        limit={state.limit}
        page={page}
        onPageChange={(value) => setView({ page: value })}
        total={filter ? filteredTotal : rowCount}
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
  tableConfig,
  row,
  visibleColumns,
}: {
  table: TableDefinition;
  tableConfig: AllTablesConfig;
  row: UnknownTableRow;
  visibleColumns: string[];
}) {
  const { search } = useLocation();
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
      {visibleColumns.map((columnName) => (
        <td key={columnName}>
          {renderColumnValue(columnName, row, table, tableConfig)}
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
                search,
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
