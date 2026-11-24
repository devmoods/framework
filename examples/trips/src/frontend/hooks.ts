import { useState, useSyncExternalStore } from 'react';
import { useOutletContext } from 'react-router';

import { getErrorMessage } from './api.js';
import { type TripRow } from './sync.js';

import { type Trip } from '../api/trips.js';

function subscribeToNetwork(listener: () => void) {
  window.addEventListener('online', listener);
  window.addEventListener('offline', listener);
  return () => {
    window.removeEventListener('online', listener);
    window.removeEventListener('offline', listener);
  };
}

export function useIsOnline() {
  return useSyncExternalStore(subscribeToNetwork, () => navigator.onLine);
}

export interface TripContext {
  tripId: string;
  /** As synced. It is missing until the first sync is done. */
  row: TripRow;
  role: Trip['role'];
  members: Trip['members'];
}

/** The trip that the page is in. See `TripLayout`. */
export function useTripContext() {
  return useOutletContext<TripContext>();
}

/** For what needs the server: pending while it waits, and what went wrong. */
export function useRequest<Args extends unknown[]>(
  send: (...args: Args) => Promise<unknown>,
) {
  const [isPending, setIsPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const run = async (...args: Args) => {
    setIsPending(true);
    setError(null);
    try {
      await send(...args);
    } catch (requestError) {
      setError(getErrorMessage(requestError));
    } finally {
      setIsPending(false);
    }
  };

  return { run, isPending, error };
}
