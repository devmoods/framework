import { createFetch } from '@devmoods/fetch';

import { getApiRootUrl } from '../basename.js';
import { toFilterParams } from '../rowFilters.js';
import {
  type GetTablesApiResponse,
  type LimitedCount,
  type RowReference,
  type UnknownTableRow,
} from '../types.js';

const fetch = createFetch({
  getRootUrl: () => {
    const basename = document
      .querySelector('meta[name="x-basename"]')
      ?.getAttribute('content');
    return getApiRootUrl(basename ?? '');
  },
  headers: {
    'X-CSRF-Token':
      document
        .querySelector('meta[name="csrf-token"]')
        ?.getAttribute('content') ?? '',
  },
});

export async function fetchTables() {
  return fetch<GetTablesApiResponse>('/tables');
}

export async function fetchTableRows<Data extends UnknownTableRow>(
  tableId: string,
  order: (keyof Data & string)[],
  limit: number,
  page: number,
  search: string,
  filters: string[],
) {
  const searchParams = toFilterParams(filters);

  for (const o of order) {
    searchParams.append('order', o);
  }
  searchParams.append('limit', limit.toString());
  searchParams.append('page', page.toString());
  if (search) {
    searchParams.append('search', search);
  }
  return fetch<Data[]>(
    `/tables/${encodeURIComponent(tableId)}?${searchParams.toString()}`,
  );
}

/** How many rows `fetchTableRows()` has for the filters and the search. */
export async function fetchMatchingRowCount(
  tableId: string,
  filters: string[],
  search: string,
) {
  const searchParams = toFilterParams(filters);

  if (search) {
    searchParams.append('search', search);
  }
  return fetch<LimitedCount>(
    `/counts/${encodeURIComponent(tableId)}?${searchParams.toString()}`,
  );
}

export async function fetchRowReferences(tableId: string, pk: string) {
  return fetch<RowReference[]>(
    `/tables/${encodeURIComponent(tableId)}/references/${encodeURIComponent(pk)}`,
  );
}

/** The values are as the form edits them, so `jsonb` is text. */
export async function fetchTableRow<Data extends UnknownTableRow>(
  tableId: string,
  pk: string | number,
) {
  return fetch<Data | null>(
    `/tables/${encodeURIComponent(tableId)}/${encodeURIComponent(pk)}?values=form`,
  );
}

export async function deleteTableRow(tableId: string, pk: string | number) {
  return fetch<undefined>(
    `/tables/${encodeURIComponent(tableId)}/${encodeURIComponent(pk)}`,
    {
      method: 'DELETE',
    },
  );
}

export async function createTableRow<Data extends UnknownTableRow>(
  tableId: string,
  data: Data,
) {
  return fetch<Data>(`/tables/${encodeURIComponent(tableId)}`, {
    method: 'POST',
    body: JSON.stringify(data),
  });
}

export async function updateTableRow<Data extends UnknownTableRow>(
  tableId: string,
  pk: string | number,
  data: Data,
) {
  return fetch<Data>(
    `/tables/${encodeURIComponent(tableId)}/${encodeURIComponent(pk)}`,
    {
      method: 'PUT',
      body: JSON.stringify(data),
    },
  );
}

export async function runRowAction(tableId: string, pk: string, name: string) {
  return fetch<undefined>(
    `/tables/${encodeURIComponent(tableId)}/${encodeURIComponent(pk)}/actions`,
    {
      method: 'POST',
      body: JSON.stringify({ name }),
    },
  );
}

/** The rows have only `foreignColumn` and `columns`. */
export async function fetchForeignKeyOptions(
  foreignTable: string,
  foreignColumn: string,
  columns: string[],
  filter: { search: string } | { value: string },
) {
  const searchParams = new URLSearchParams(filter);

  for (const column of columns) {
    searchParams.append('columns', column);
  }

  return fetch<UnknownTableRow[]>(
    `/tables/${encodeURIComponent(foreignTable)}/suggestions/${encodeURIComponent(foreignColumn)}?${searchParams.toString()}`,
  );
}
