import { useMemo, useSyncExternalStore } from 'react';

import { api } from './api.js';
import { session } from './session.js';
import { createStore, useStore } from './store.js';
import { getSyncErrorCount, sync } from './sync.js';
import { type TemplateItem } from './templates.js';

import { type Trip } from '../api/trips.js';

export type Member = Trip['members'][0];

/**
 * The trips of the user and who is on them, as the server last said. Kept on
 * the device, so they can be opened offline.
 */
export const trips = createStore<Trip[]>('sekk:trips', []);

/**
 * Deleted on this device, or by somebody else. It stays in `trips` until the
 * server agrees, so the delete is sent.
 */
function isDeleted(tripId: string) {
  const { pulled, pending } = sync.status(tripId);
  return (pulled || pending > 0) && !sync.get(tripId, 'trips', tripId);
}

/**
 * Whether the server has all changes. Not when the trip could not be read from
 * IndexedDB: then `pending` is 0, but nobody knows.
 */
function isSent(tripId: string) {
  const { loaded, pending } = sync.status(tripId);
  return loaded && pending === 0;
}

function tripDeletions(all: Trip[]) {
  // A failed clear can drop a trip from memory without notifying us.
  // Compare each change with the last snapshot React read.
  let deleted: boolean[] = [];

  function getSnapshot() {
    const next = all.map(({ id }) => isDeleted(id));
    if (next.some((value, i) => value !== deleted[i])) {
      deleted = next;
    }
    return deleted;
  }

  function subscribe(listener: () => void) {
    // Each card follows its own row. After an error, check the whole list
    // again to retry failed reads.
    let seenErrors = getSyncErrorCount();
    const stops = all.map(({ id }, i) =>
      sync.subscribe(id, () => {
        const errors = getSyncErrorCount();
        if (isDeleted(id) !== deleted[i] || errors !== seenErrors) {
          seenErrors = errors;
          listener();
        }
      }),
    );
    return () => stops.forEach((stop) => stop());
  }

  return { getSnapshot, subscribe };
}

/** The trips to show. */
export function useTrips() {
  const all = useStore(trips);
  const { subscribe, getSnapshot } = useMemo(() => tripDeletions(all), [all]);
  const deleted = useSyncExternalStore(subscribe, getSnapshot);
  return all.filter((_, i) => !deleted[i]);
}

/**
 * What the server says, and the trips on this device to keep that it does not
 * have, like one that is made here and not sent.
 */
export function mergeTrips(
  local: Trip[],
  server: Trip[],
  isKept: (tripId: string) => boolean,
): Trip[] {
  const known = new Set(server.map((trip) => trip.id));
  return [
    ...server,
    ...local.filter((trip) => !known.has(trip.id) && isKept(trip.id)),
  ];
}

/** Reads the trips from IndexedDB, so `pending` can be trusted. */
async function loadTrips() {
  await Promise.all(trips.get().map((trip) => sync.load(trip.id)));
}

export function fetchTrips() {
  return api<Trip[]>('GET', '/trips');
}

/** `answer` is from `fetchTrips()`, when the list is asked for already. */
export async function refreshTrips(answer?: Promise<Trip[]>) {
  await loadTrips();
  const sent = new Set(
    trips
      .get()
      .map((trip) => trip.id)
      .filter(isSent),
  );
  const server = await (answer ?? fetchTrips());

  // Not the ones that are made, changed or sent while the server was answering
  const known = new Set(server.map((trip) => trip.id));
  const lost = new Set(
    [...sent].filter((tripId) => !known.has(tripId) && isSent(tripId)),
  );

  // One that fails stays in the list, so it is tried again on the next refresh.
  // The rest of the answer is used anyway.
  await Promise.all(
    [...lost].map((tripId) =>
      sync.clear(tripId).catch((error: unknown) => {
        lost.delete(tripId);
        // oxlint-disable-next-line no-console
        console.error('Failed to remove a trip from the device:', error);
      }),
    ),
  );
  trips.set(mergeTrips(trips.get(), server, (tripId) => !lost.has(tripId)));
}

/**
 * The server does not let us sync the trip. Forget it, if it is also gone from
 * the list: an old server can answer 404 during a deploy.
 *
 * A trip that is made here and never sent is not in the list anyway, so it is
 * kept, and sent later.
 *
 * Its rows are removed from the device. Changes that are not sent are kept
 * until the user logs out, with the rows. If the user joins the trip again
 * before that, they are sent.
 *
 * Resolves to the trip when it is forgotten, but not when the user deleted it
 * on this device: they know that already.
 */
export async function forgetIfGone(tripId: string) {
  await sync.load(tripId);
  const { loaded, pulled } = sync.status(tripId);
  if (!loaded || (!pulled && sync.get(tripId, 'trips', tripId))) {
    return undefined;
  }
  const server = await fetchTrips();
  const lost = trips.get().find((trip) => trip.id === tripId);
  if (!lost || server.some((trip) => trip.id === tripId)) {
    return undefined;
  }
  const row = sync.get(tripId, 'trips', tripId);

  if (isSent(tripId) || isDeleted(tripId)) {
    await sync.clear(tripId);
  }
  trips.set(trips.get().filter((trip) => trip.id !== tripId));
  return row && lost;
}

/**
 * Sends what is waiting, and gets all trips to the device before it is
 * needed. Opening a trip keeps that one in sync after that.
 *
 * A login asks for the list early, and gives it as `answer`. It is only used
 * when there was nothing to send first. Else a trip that was just sent would be
 * missing in it, and be removed from the device.
 */
export async function syncEverything(answer?: Promise<Trip[]>) {
  if (!session.get() || navigator.onLine === false) {
    return;
  }
  // First what is made here, so it is in the answer from the server
  await Promise.all(trips.get().map((trip) => sync.sync(trip.id)));
  const synced = new Set(trips.get().map((trip) => trip.id));
  await refreshTrips(synced.size === 0 ? answer : undefined);
  await Promise.all(
    trips
      .get()
      .filter((trip) => !synced.has(trip.id))
      .map((trip) => sync.sync(trip.id)),
  );
}

/**
 * Gets a trip that the user just joined to the device. To open it takes only
 * the list and its rows, so they are fetched at the same time. The other trips
 * are synced after the list, and nobody waits for them.
 */
export async function syncJoinedTrip(tripId: string) {
  const refreshAndSyncOthers = async () => {
    await refreshTrips();

    for (const { id } of trips.get()) {
      if (id !== tripId) {
        void sync.sync(id);
      }
    }
  };

  await Promise.all([refreshAndSyncOthers(), sync.sync(tripId)]);
}

export async function countUnsent() {
  await loadTrips();
  return trips
    .get()
    .reduce((sum, trip) => sum + sync.status(trip.id).pending, 0);
}

interface NewTrip {
  name: string;
  destination: string;
  startsOn: string | null;
  endsOn: string | null;
  items: TemplateItem[];
}

/** Works offline. The server makes the user the owner when it is sent. */
export async function createTrip({ items, ...data }: NewTrip) {
  const { id: userId, name } = session.get()!;
  const id = crypto.randomUUID();

  await sync.mutate(id, (tx) => {
    tx.insert('trips', { id, ...data });
    for (const item of items) {
      tx.insert('items', {
        quantity: 1,
        ...item,
        assigneeId: null,
        packed: false,
      });
    }
  });

  trips.set([
    ...trips.get(),
    {
      id,
      name: data.name,
      role: 'owner',
      members: [{ id: userId, name, role: 'owner' }],
    },
  ]);
  return id;
}

/** Works offline. It is out of the list right away, see `isDeleted`. */
export async function deleteTrip(tripId: string) {
  await sync.delete(tripId, 'trips', tripId);
}
