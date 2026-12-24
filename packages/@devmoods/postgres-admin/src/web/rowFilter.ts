import { useCallback } from 'react';
import { useLocation, useNavigate } from 'react-router';

/** Shows only the rows that have `value` in the foreign key `column`. */
export interface RowFilter {
  column: string;
  value: string;
}

export function parseRowFilter(searchParams: URLSearchParams) {
  const column = searchParams.get('column');
  const value = searchParams.get('value');

  return column != null && value != null ? { column, value } : null;
}

/** Goes back to the row list, and keeps its filter, which is in the URL. */
export function useCloseModal() {
  const navigate = useNavigate();
  const { search } = useLocation();

  return useCallback(
    () => void navigate({ pathname: '..', search }, { replace: true }),
    [navigate, search],
  );
}
