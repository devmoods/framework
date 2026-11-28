import { useCallback, useEffect, useSyncExternalStore } from 'react';

import { type Entities, type SpaceStatus, type SyncClient } from './client.js';

export type * from './client.js';

const noRows: never[] = [];
const serverStatus: SpaceStatus = {
  status: 'pending',
  pending: 0,
  pulled: false,
  loaded: false,
};
const noSpaceStatus: SpaceStatus = {
  status: 'synced',
  pending: 0,
  pulled: false,
  // Nothing to read
  loaded: true,
};

function useConnectedStore<E extends Entities<E>, T>(
  client: SyncClient<E>,
  spaceId: string | null | undefined,
  read: (spaceId: string) => T,
  serverValue: T,
  noSpaceValue: T,
) {
  // Reading a space keeps it in sync. Components share one connection.
  useEffect(
    () => (spaceId ? client.connect(spaceId) : undefined),
    [client, spaceId],
  );
  const subscribe = useCallback(
    (listener: () => void) =>
      spaceId ? client.subscribe(spaceId, listener) : () => {},
    [client, spaceId],
  );
  return useSyncExternalStore(
    subscribe,
    () => (spaceId ? read(spaceId) : noSpaceValue),
    () => (spaceId ? serverValue : noSpaceValue),
  );
}

/**
 * The rows of an entity in a space, kept in sync while mounted. Without a
 * space, there are none.
 */
export function useRows<E extends Entities<E>, K extends keyof E & string>(
  client: SyncClient<E>,
  spaceId: string | null | undefined,
  entity: K,
): E[K][] {
  return useConnectedStore(
    client,
    spaceId,
    (id) => client.rows(id, entity),
    noRows,
    noRows,
  );
}

/** Whether edits have reached the server, kept in sync while mounted. */
export function useSyncStatus<E extends Entities<E>>(
  client: SyncClient<E>,
  spaceId: string | null | undefined,
): SpaceStatus {
  return useConnectedStore(
    client,
    spaceId,
    (id) => client.status(id),
    serverStatus,
    noSpaceStatus,
  );
}
