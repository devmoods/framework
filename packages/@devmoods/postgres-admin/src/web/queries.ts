import { useToast } from '@devmoods/ui';
import {
  type QueryClient,
  queryOptions,
  skipToken,
  useMutation,
  usePrefetchQuery,
  useQuery,
  useQueryClient,
  useSuspenseQuery,
} from '@tanstack/react-query';

import {
  createTableRow,
  deleteTableRow,
  fetchForeignKeyOptions,
  fetchMatchingRowCount,
  fetchRowReferences,
  fetchTableRow,
  fetchTableRows,
  fetchTables,
  updateTableRow,
} from './api.client.js';

import {
  MIN_SEARCH_LENGTH,
  type TableDefinition,
  type UnknownTableRow,
} from '../types.js';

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

const databaseOptions = queryOptions({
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
      estimatedRowCounts: new Set(response.jsonData?.estimatedRowCounts ?? []),
      databaseName: response.jsonData?.databaseName ?? 'unknown',
    } as Database;
  },
});

export function useDatabase({ refetchOnMount = true } = {}) {
  return useSuspenseQuery({ ...databaseOptions, refetchOnMount });
}

interface UseTableRowsOptions {
  order: string[];
  page: number;
  limit: number;
  search: string;
  /** As in the URL, see `rowFilters.ts`. */
  filters: string[];
}

// The API ignores shorter searches. Keep one cache entry for the same rows.
function rowSearch(text: string) {
  return text.length >= MIN_SEARCH_LENGTH ? text : '';
}

function tableRowsKey(
  tableId: string,
  { order, limit, page, search: text, filters }: UseTableRowsOptions,
) {
  const search = rowSearch(text);

  return ['tables', tableId, { order, limit, page, search, filters }];
}

/**
 * Starts loading the tables and the first rows of one of them, before React
 * renders. Else the rows are not asked for until the tables are here. The
 * hooks use the same requests.
 */
export function preloadTableRows(
  queryClient: QueryClient,
  tableId: string,
  options: UseTableRowsOptions,
) {
  const { order, limit, page, search, filters } = options;
  const queryKey = tableRowsKey(tableId, options);

  // First, so the server reads the schema once for both requests. The hooks
  // handle the errors.
  queryClient
    .query(databaseOptions)
    .then(async ({ tables }) => {
      // The list shares the early request for the rows, so it does not start
      // the count itself. The count needs the schema that the tables have read.
      if (tables[tableId] && (rowSearch(search) || filters.length > 0)) {
        await queryClient.query(
          matchingRowCountOptions(tableId, filters, search),
        );
      }
    })
    .catch(() => {});

  queryClient
    .query({
      queryKey,
      queryFn: () =>
        fetchTableRows(
          tableId,
          order,
          limit,
          page,
          rowSearch(search),
          filters,
          // The columns can have changed since the server last read them
          { freshSchema: true },
        ).then((response) => response.jsonData!),
    })
    .catch(() => {
      // The list has not asked for the rows yet, so let it try itself.
      if (!queryClient.getQueryData(databaseOptions.queryKey)) {
        queryClient.removeQueries({ queryKey, exact: true });
      }
    });
}

export function useTableRows(
  tableId: string,
  { order, limit, page, search: text, filters }: UseTableRowsOptions,
) {
  const search = rowSearch(text);

  return useSuspenseQuery({
    queryKey: tableRowsKey(tableId, { order, limit, page, search, filters }),
    queryFn: async ({ client }) => {
      const rows = fetchTableRows(tableId, order, limit, page, search, filters);

      // The list suspends here. Start a new count now and leave refetches
      // and errors to useMatchingRowCount when the rows arrive.
      if (search || filters.length > 0) {
        const count = matchingRowCountOptions(tableId, filters, search);
        if (!client.getQueryState(count.queryKey)) {
          void client.query(count).catch(() => {});
        }
      }

      return (await rows).jsonData!;
    },
  });
}

function matchingRowCountOptions(
  tableId: string,
  filters: string[],
  text: string,
) {
  const search = rowSearch(text);

  return queryOptions({
    queryKey: ['tables', tableId, 'count', filters, search],
    queryFn: () =>
      fetchMatchingRowCount(tableId, filters, search).then((r) => r.jsonData!),
    // Else a new filter is counted twice: by the form and then by the list.
    staleTime: 10_000,
  });
}

/** The count of the rows in a list with filters or a search. */
export function useMatchingRowCount(
  tableId: string,
  filters: string[],
  search: string,
  { enabled }: { enabled: boolean },
) {
  return useQuery({
    ...matchingRowCountOptions(tableId, filters, search),
    enabled,
  });
}

/** Gives a function that throws if the API can not read one of the filters. */
export function useCheckFilters(tableId: string) {
  const queryClient = useQueryClient();

  return (filters: string[], search: string) =>
    queryClient.query(matchingRowCountOptions(tableId, filters, search));
}

export function useRowReferences(tableId: string, pk: string | null) {
  return useQuery({
    queryKey: ['tables', tableId, 'references', pk],
    queryFn:
      pk != null
        ? () => fetchRowReferences(tableId, pk).then((r) => r.jsonData!)
        : skipToken,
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
  const row = queryOptions({
    queryKey: ['tables', tableId, 'rows', pk],
    queryFn: () => {
      if (pk == null) {
        return {};
      }
      return fetchTableRow(tableId, pk).then((r) => r.jsonData);
    },
    // Keep the one-second minimums of useSuspenseQuery.
    gcTime: 1000,
    staleTime: 1000,
  });

  usePrefetchQuery(row);
  return useQuery({
    ...row,
    // The form compares edits with this row. Keep it when going back online.
    refetchOnReconnect: false,
    throwOnError: (_, query) => query.state.data === undefined,
  });
}

/** The rows a foreign key can point to that match the text, best first. */
export async function searchForeignKeyRows(
  foreignTable: string,
  foreignColumn: string,
  columns: string[],
  search: string,
  signal: AbortSignal,
) {
  const { jsonData } = await fetchForeignKeyOptions(
    foreignTable,
    foreignColumn,
    columns,
    { search },
    signal,
  );
  return jsonData ?? [];
}

/** The row that a foreign key points to, with the columns of its label. */
export function useForeignKeyRow(
  foreignTable: string,
  foreignColumn: string,
  columns: string[],
  key: string,
) {
  return useQuery({
    queryKey: ['foreign-key-row', foreignTable, foreignColumn, columns, key],
    queryFn: async ({ signal }) => {
      const { jsonData } = await fetchForeignKeyOptions(
        foreignTable,
        foreignColumn,
        columns,
        { value: key },
        signal,
      );
      return jsonData?.[0] ?? null;
    },
    enabled: key !== '',
  });
}
