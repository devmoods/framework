import {
  createSyncClient,
  fromStore,
  indexedDBStore,
  localStorageStore,
  SyncHttpError,
} from '@devmoods/sync-engine/client';
import { useCallback, useSyncExternalStore } from 'react';

import { csrfFetch } from './api.js';
import { session } from './session.js';

import { type Entities } from '../api/sync.js';

export type TripRow = Entities['trips'];
export type ItemRow = Entities['items'];
export type PlanRow = Entities['plans'];
export type ExpenseRow = Entities['expenses'];

type SyncProblem =
  | { type: 'loggedOut' }
  | { type: 'noAccess'; tripId: string }
  | { type: 'refused'; reason: string };

const listeners = new Set<(problem: SyncProblem) => void>();

/** Tells the app about what it must act on. Being offline is not one. */
export function onSyncProblem(listener: (problem: SyncProblem) => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

const report = (problem: SyncProblem) =>
  listeners.forEach((listener) => listener(problem));

let syncErrors = 0;

/**
 * An initial read from IndexedDB can fail without a trip notification.
 * The list checks this count so the next notification retries the read.
 */
export function getSyncErrorCount() {
  return syncErrors;
}

/**
 * Every trip is a space. The edits are stored here until they are sent, in
 * IndexedDB, which holds far more than localStorage. Devices that kept their
 * trips in localStorage before get them moved over, also the unsent edits.
 */
export const sync = createSyncClient<Entities>({
  name: 'sekk',
  url: '/api/v1/sync',
  store: indexedDBStore('sekk'),
  migrate: fromStore(localStorageStore('sekk')),
  fetch(url, init) {
    // Whose changes these are. Somebody else can have logged in since they
    // were made, and then the server must not take them.
    const headers = new Headers(init?.headers);
    headers.set('X-Sync-User', session.get()?.id ?? '');
    return csrfFetch(url, { ...init, headers });
  },
  onError(error, tripId) {
    syncErrors++;
    if (!(error instanceof SyncHttpError)) {
      // No coverage. The client tries again by itself.
      return;
    }
    if (error.status === 401) {
      report({ type: 'loggedOut' });
    } else if (error.status === 404) {
      report({ type: 'noAccess', tripId });
    }
  },
  onReject(_, reason) {
    report({ type: 'refused', reason });
  },
});

/**
 * The trip as it is on this device. Unlike `useRows` it does not keep a
 * connection open, so a list of trips does not open one for each.
 */
export function useLocalTrip(tripId: string): TripRow | undefined {
  const subscribe = useCallback(
    (listener: () => void) => sync.subscribe(tripId, listener),
    [tripId],
  );
  return useSyncExternalStore(subscribe, () =>
    sync.get(tripId, 'trips', tripId),
  );
}
