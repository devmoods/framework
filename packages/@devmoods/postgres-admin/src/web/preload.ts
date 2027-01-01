import { type QueryClient } from '@tanstack/react-query';
import { type createBrowserRouter } from 'react-router';

import { preloadTableRows } from './queries.js';
import { readSavedTableConfig } from './state.js';

type RouterState = ReturnType<typeof createBrowserRouter>['state'];

/** The filters in the URL, without duplicates. */
export function getFilters(searchParams: URLSearchParams) {
  return [...new Set(searchParams.getAll('filter'))];
}

/**
 * The first page and search of a list with filters. The saved ones are for the
 * whole table, and could hide the rows of a filter.
 */
export function getFilteredView(locationState: unknown) {
  return {
    page: 1,
    search: (locationState as { search?: string } | null)?.search ?? '',
  };
}

/**
 * Starts loading the rows that `TableRowsPage` shows first, if the page is for
 * a table. If it asks for other rows in the end, it loads those as usual.
 */
export function preloadPage(
  queryClient: QueryClient,
  databaseName: string,
  { location, matches }: Pick<RouterState, 'location' | 'matches'>,
) {
  const tableId = matches.at(-1)?.params.tableId;
  if (!tableId) {
    return;
  }

  const config = readSavedTableConfig(databaseName, tableId);
  const filters = getFilters(new URLSearchParams(location.search));
  const { page, search } =
    filters.length > 0 ? getFilteredView(location.state) : config;

  preloadTableRows(queryClient, tableId, {
    order: config.sortBy,
    limit: config.limit,
    page,
    search,
    filters,
  });
}
