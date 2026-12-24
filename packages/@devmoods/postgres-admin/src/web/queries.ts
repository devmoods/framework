import { useToast } from '@devmoods/ui';
import {
  skipToken,
  useMutation,
  useQuery,
  useQueryClient,
  useSuspenseQuery,
} from '@tanstack/react-query';

import {
  createTableRow,
  deleteTableRow,
  fetchFilteredRowCount,
  fetchForeignKeyOptions,
  fetchRowReferences,
  fetchTableRow,
  fetchTableRows,
  fetchTables,
  updateTableRow,
} from './api.client.js';
import { type RowFilter } from './rowFilter.js';

import { type TableDefinition, type UnknownTableRow } from '../types.js';

export interface Database {
  databaseName: string;
  tables: Record<string, TableDefinition>;
  tableIds: string[];
  rowCounts: Record<string, number>;
  estimatedRowCounts: Set<string>;
}

function updateCachedRowCount(
  queryClient: ReturnType<typeof useQueryClient>,
  tableId: string,
  change: number,
) {
  queryClient.setQueryData<Database>(['database'], (database) => {
    if (!database) {
      return database;
    }
    return {
      ...database,
      rowCounts: {
        ...database.rowCounts,
        [tableId]: Math.max(0, (database.rowCounts[tableId] ?? 0) + change),
      },
    };
  });
}

export function useDatabase() {
  return useSuspenseQuery({
    queryKey: ['database'],
    queryFn: async () => {
      const response = await fetchTables();
      const tableIds: string[] = [];
      const tables: Record<string, TableDefinition> = {};

      for (const table of response.jsonData?.tables ?? []) {
        tableIds.push(table.tableId);
        tables[table.tableId] = table;
      }

      return {
        tableIds,
        tables,
        rowCounts: response.jsonData?.rowCounts ?? {},
        estimatedRowCounts: new Set(
          response.jsonData?.estimatedRowCounts ?? [],
        ),
        databaseName: response.jsonData?.databaseName ?? 'unknown',
      } as Database;
    },
  });
}

interface UseTableRowsOptions {
  order: string[];
  page: number;
  limit: number;
  search: string;
  filter: RowFilter | null;
}

export function useTableRows(
  tableId: string,
  { order, limit, page, search, filter }: UseTableRowsOptions,
) {
  return useSuspenseQuery({
    queryKey: ['tables', tableId, { order, limit, page, search, filter }],
    queryFn: () =>
      fetchTableRows(tableId, order, limit, page, search, filter).then(
        (r) => r.jsonData!,
      ),
  });
}

/** The count of the rows in a filtered list. */
export function useFilteredRowCount(
  tableId: string,
  filter: RowFilter | null,
  search: string,
) {
  return useQuery({
    queryKey: ['tables', tableId, 'count', filter, search],
    queryFn: filter
      ? () =>
          fetchFilteredRowCount(tableId, filter, search).then(
            (r) => r.jsonData!,
          )
      : skipToken,
  });
}

export function useRowReferences(tableId: string, pk: string) {
  return useQuery({
    queryKey: ['tables', tableId, 'references', pk],
    queryFn: () => fetchRowReferences(tableId, pk).then((r) => r.jsonData!),
  });
}

export function useUpdateTableRowMutation(tableId: string) {
  const queryClient = useQueryClient();
  const toast = useToast();
  return useMutation({
    mutationFn: async ({
      pk,
      data,
    }: {
      pk: string | number | null;
      data: UnknownTableRow;
    }) => {
      if (pk == null) {
        return createTableRow(tableId, data);
      }
      return updateTableRow(tableId, pk, data);
    },
    onSuccess: (_, variables) => {
      void queryClient.invalidateQueries({ queryKey: ['tables', tableId] });
      if (variables.pk == null) {
        updateCachedRowCount(queryClient, tableId, 1);
      }
    },
    onError: () => {
      toast({
        title: 'Failed to update row',
        description: '',
        intent: 'error',
      });
    },
  });
}

export function useDeleteTableRowMutation(tableId: string) {
  const queryClient = useQueryClient();
  const toast = useToast();
  return useMutation({
    mutationFn: (pk: string | number) => deleteTableRow(tableId, pk),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['tables', tableId] });
      updateCachedRowCount(queryClient, tableId, -1);
    },
    onError: () => {
      toast({
        title: 'Failed to delete row',
        description: '',
        intent: 'error',
      });
    },
  });
}

export function useTableRowData(
  tableId: string,
  pk: string | number | null | undefined,
) {
  return useSuspenseQuery({
    queryKey: ['tables', tableId, 'rows', pk],
    queryFn: () => {
      if (pk == null) {
        return {};
      }
      return fetchTableRow(tableId, pk).then((r) => r.jsonData);
    },
    // The form saves what is not like this row. So it opens with a new one,
    // and the row does not change while the form is open.
    gcTime: 0,
    refetchOnReconnect: false,
  });
}

export function useForeignKeyOptions(
  foreignTable: string,
  foreignColumn: string,
  columns: string[],
  filter: { search: string } | { value: string },
  { enabled }: { enabled: boolean },
) {
  return useQuery({
    queryKey: [
      'foreign-key-options',
      foreignTable,
      foreignColumn,
      columns,
      filter,
    ],
    queryFn: () =>
      fetchForeignKeyOptions(foreignTable, foreignColumn, columns, filter).then(
        (r) => r.jsonData ?? [],
      ),
    enabled,
  });
}
