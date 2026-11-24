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

export function useTrips() {
  return useStore(trips);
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

export async function refreshTrips() {
  const before = new Set(trips.get().map((trip) => trip.id));
  const server = await api<Trip[]>('GET', '/trips');
  trips.set(
    mergeTrips(
      trips.get(),
      server,
      (tripId) =>
        sync.status(tripId).pending > 0 ||
        // Made or sent while the server was answering
        !before.has(tripId),
    ),
  );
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

export function countUnsent() {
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

export async function deleteTrip(tripId: string) {
  await sync.delete(tripId, 'trips', tripId);
  trips.set(trips.get().filter((trip) => trip.id !== tripId));
}
