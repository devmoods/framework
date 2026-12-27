import { useCallback, useSyncExternalStore } from 'react';

import { api } from './api.js';
import { session } from './session.js';
import { createStore, useStore } from './store.js';
import { sync } from './sync.js';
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

/** The trips to show. */
export function useTrips() {
  const all = useStore(trips);
  const subscribe = useCallback(
    (listener: () => void) => {
      const stops = all.map((trip) => sync.subscribe(trip.id, listener));
      return () => stops.forEach((stop) => stop());
    },
    [all],
  );
  const deleted = useSyncExternalStore(subscribe, () =>
    all
      .map((trip) => trip.id)
      .filter(isDeleted)
      .join(),
  );
  return all.filter((trip) => !deleted.includes(trip.id));
}

export function useTrip(tripId: string) {
  return useTrips().find((trip) => trip.id === tripId);
}

/**
 * What the server says, and the trips made on this device that it has not
 * heard of yet.
 */
export function mergeTrips(
  local: Trip[],
  server: Trip[],
  isUnsent: (tripId: string) => boolean,
): Trip[] {
  const known = new Set(server.map((trip) => trip.id));
  return [
    ...server,
    ...local.filter((trip) => !known.has(trip.id) && isUnsent(trip.id)),
  ];
}

/** Reads the trips from IndexedDB, so `pending` can be trusted. */
async function loadTrips() {
  await Promise.all(trips.get().map((trip) => sync.load(trip.id)));
}

/**
 * Takes the rows of trips the user is not on any more off the device. Changes
 * that are not sent are kept until the user logs out, with the rows they
 * belong to. If the user joins the trip again before that, they are sent.
 */
async function clearLost(tripIds: string[]) {
  await Promise.all(
    tripIds
      .filter(
        (tripId) => sync.status(tripId).pending === 0 || isDeleted(tripId),
      )
      .map((tripId) => sync.clear(tripId)),
  );
}

export async function refreshTrips() {
  await loadTrips();
  const sent = new Set(
    trips
      .get()
      .map((trip) => trip.id)
      .filter((tripId) => sync.status(tripId).pending === 0),
  );
  const server = await api<Trip[]>('GET', '/trips');

  const merge = () =>
    mergeTrips(
      trips.get(),
      server,
      (tripId) =>
        sync.status(tripId).pending > 0 ||
        // Made or sent while the server was answering
        !sent.has(tripId),
    );
  const kept = new Set(merge().map((trip) => trip.id));

  // Before they are out of the list, so it is tried again if it fails
  await clearLost([...sent].filter((tripId) => !kept.has(tripId)));
  trips.set(merge());
}

/**
 * The server does not let us sync the trip. Forget it, if it is also gone from
 * the list: an old server can answer 404 during a deploy.
 *
 * A trip that is made here and never sent is not in the list anyway, so it is
 * kept, and sent later.
 *
 * Resolves to the trip when it is forgotten, but not when the user deleted it
 * on this device: they know that already.
 */
export async function forgetIfGone(tripId: string) {
  await sync.load(tripId);
  if (!sync.status(tripId).pulled && sync.get(tripId, 'trips', tripId)) {
    return undefined;
  }
  const server = await api<Trip[]>('GET', '/trips');
  const lost = trips.get().find((trip) => trip.id === tripId);
  if (!lost || server.some((trip) => trip.id === tripId)) {
    return undefined;
  }
  const row = sync.get(tripId, 'trips', tripId);

  await clearLost([tripId]);
  trips.set(trips.get().filter((trip) => trip.id !== tripId));
  return row && lost;
}

/**
 * Sends what is waiting, and gets all trips to the device before it is
 * needed. Opening a trip keeps that one in sync after that.
 */
export async function syncEverything() {
  if (!session.get() || navigator.onLine === false) {
    return;
  }
  // First what is made here, so it is in the answer from the server
  await Promise.all(trips.get().map((trip) => sync.sync(trip.id)));
  const synced = new Set(trips.get().map((trip) => trip.id));
  await refreshTrips();
  await Promise.all(
    trips
      .get()
      .filter((trip) => !synced.has(trip.id))
      .map((trip) => sync.sync(trip.id)),
  );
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
