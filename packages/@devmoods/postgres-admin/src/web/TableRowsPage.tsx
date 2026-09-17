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

function replacePlaceholders(
  template: string,
  values: Record<string, unknown>,
): string {
  return template.replace(/\{\{\s*(\w+)\s*\}\}/g, (match, variableName) => {
    if (Object.prototype.hasOwnProperty.call(values, variableName)) {
      const value = values[variableName];
      if (value == null) {
        return '';
      }
      return String(value);
    }
    return match;
  });
}

const renderPre = (value: unknown) => (
  <pre style={{ maxWidth: 250 }}>{JSON.stringify(value)}</pre>
);

function renderDisplayType(
  columnName: string,
  row: UnknownTableRow,
  columnConfig: TableConfig['columns'][string],
) {
  const value = row[columnName];
  switch (columnConfig.displayType) {
    case 'format-string': {
      return replacePlaceholders(columnConfig.valueTemplate || '', row);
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
      return formatISO(new Date(value), { representation: 'date' });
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
    return <Badge style={{ opacity: 0.4 }}>NULL</Badge>;
  }

  const metadata = table.columnMetadata[columnName] || undefined;
  const columnConfig = tableConfig[table.tableName].columns[columnName];

  if (metadata && metadata.foreignKeys.length > 0) {
    const fk = metadata.foreignKeys.at(0)!;
    const foreignPk = rowValue;
    return (
      <Link to={`/${fk?.table}/edit/${foreignPk}`}>
        <Badge>{renderDisplayType(columnName, row, columnConfig)}</Badge>
      </Link>
    );
  }

  return renderDisplayType(
    columnName,
    row,
    tableConfig[table.tableName].columns[columnName],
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
    />
  );
}

function TableDetailsInner({
  table,
  rowCount,
}: {
  table: TableDefinition;
  rowCount: number;
}) {
  const tableConfig = useTableConfig();
  const state = tableConfig[table.tableName] ?? defaultConfig;
  const throttledSearch = useThrottle(state.search, 500);
  const setTableState = useSetTableConfig();
  const { sortColumns, getThProps } = useSorting(tableSorting, {
    initialSortingColumns: state.sortBy,
  });

  useEffect(() => {
    setTableState(table.tableName, { sortBy: sortColumns });
  }, [sortColumns, table.tableName, setTableState]);

  const { data: rows } = useTableRows(table.tableName, {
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
      <Stack horizontal justifyContent="space-between">
        <Stack horizontal className="dmk-margin-bottom-l" spacing="xs">
          <div>
            <h1 className="dmk-text-title2">{state.displayName}</h1>
            <div className="dmk-text-subhead dmk-text-muted dmk-margin-top-s">
              {rowCount} rows
            </div>
          </div>

          <Button as={Link} to="config" variant="text" size="s">
            <IoSettingsOutline className="dmk-margin-right-xs" />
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
            setTableState(table.tableName, { search: e.currentTarget.value })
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
          onLimitChange={(v) => setTableState(table.tableName, { limit: v })}
          page={page}
          onPageChange={(p) => setTableState(table.tableName, { page: p })}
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
  const deleteMutation = useDeleteTableRowMutation(table.tableName);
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
