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
import { formatISO } from 'date-fns';
import { memo, useEffect, type ReactNode } from 'react';
import { IoIosAddCircleOutline } from 'react-icons/io';
import { IoSettingsOutline } from 'react-icons/io5';
import { Link, Route, Routes, useParams } from 'react-router';

import { formatRecordLabel, formatRowCount } from './labels.js';
import {
  useDatabase,
  useDeleteTableRowMutation,
  useTableRows,
} from './queries.js';
import { RowEditorModal } from './RowEditorModal.js';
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
      return formatISO(new Date(value));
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
  const { data: database } = useDatabase();
  const table = database?.tables[tableId];

  if (!table) {
    return null;
  }

  return (
    <TableDetailsInner
      key={tableId}
      table={table}
      rowCount={database.rowCounts[tableId]}
      rowCountEstimated={database.estimatedRowCounts.has(tableId)}
    />
  );
}

function TableDetailsInner({
  table,
  rowCount,
  rowCountEstimated,
}: {
  table: TableDefinition;
  rowCount: number;
  rowCountEstimated: boolean;
}) {
  const tableConfig = useTableConfig();
  const state = tableConfig[table.tableId] ?? defaultConfig;
  const throttledSearch = useThrottle(state.search, 500);
  const setTableState = useSetTableConfig();
  const { sortColumns, getThProps } = useSorting(tableSorting, {
    initialSortingColumns: state.sortBy,
  });

  useEffect(() => {
    setTableState(table.tableId, { sortBy: sortColumns });
  }, [sortColumns, table.tableId, setTableState]);

  const { data: rows } = useTableRows(table.tableId, {
    page: state.page,
    limit: state.limit,
    order: sortColumns,
    search: throttledSearch,
  });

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
              {formatRowCount(rowCount, rowCountEstimated)}
            </div>
          </div>

          <Button
            as={Link}
            to="config"
            variant="text"
            size="s"
            aria-label="Table display settings"
          >
            <IoSettingsOutline />
          </Button>
        </Stack>
        <Button as={Link} to="new" variant="outlined" size="s">
          <IoIosAddCircleOutline className="dmk-margin-right-xs" /> Insert row
        </Button>
      </Stack>

      <div className="dmk-margin-bottom-l">
        <SearchInput
          value={state.search}
          onChange={(e) =>
            setTableState(table.tableId, { search: e.currentTarget.value })
          }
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
        page={state.page}
        total={rowCount}
        table={table}
      />
    </main>
  );
}

export const TableDetailsInnerFooter = memo(function TableDetailsInnerFooter({
  limit,
  page,
  total,
  table,
}: {
  limit: number;
  page: number;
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
          onPageChange={(p) => setTableState(table.tableId, { page: p })}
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
              to={`edit/${encodeURIComponent(String(primaryKeyValue))}`}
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
