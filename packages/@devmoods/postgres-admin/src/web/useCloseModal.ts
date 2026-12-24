import { useCallback } from 'react';
import { useLocation, useNavigate } from 'react-router';

/** Goes back to the row list, and keeps its filters, which are in the URL. */
export function useCloseModal() {
  const navigate = useNavigate();
  const { search } = useLocation();

  return useCallback(
    () => void navigate({ pathname: '..', search }, { replace: true }),
    [navigate, search],
  );
}
