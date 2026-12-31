import 'fake-indexeddb/auto';
import { HttpError } from '@devmoods/fetch';
import { testIsolation } from '@devmoods/postgres/vitest';
import {
  createSyncClient,
  indexedDBStore,
  localStorageStore,
} from '@devmoods/sync-engine/client';

import {
  createApp,
  createUser,
  join,
  stubLocalStorage,
  type Device,
} from './utils.js';

import { postgres } from '../api/setup.js';
import { type Entities } from '../api/sync.js';
import { type User } from '../api/users.js';
import { logOut } from '../frontend/account.js';
import { getErrorMessage } from '../frontend/api.js';
import { session } from '../frontend/session.js';
import { onSyncProblem, sync } from '../frontend/sync.js';
import {
  countUnsent,
  createTrip,
  deleteTrip,
  forgetIfGone,
  refreshTrips,
  syncEverything,
  syncJoinedTrip,
  trips,
} from '../frontend/trips.js';

// The code that runs on the device, against the real API

const isolate = testIsolation(postgres);

let respond: ((path: string) => Response | undefined) | undefined;

beforeEach(async () => {
  stubLocalStorage();
  await sync.clear();
  respond = undefined;
});

/** Makes this the device of a user. */
function switchTo(url: string, device: Device, user: User) {
  const NodeRequest = Request;
  class PageRequest extends NodeRequest {
    constructor(input: RequestInfo | URL, init?: RequestInit) {
      super(typeof input === 'string' ? new URL(input, url) : input, init);
    }
  }
  vi.stubGlobal('Request', PageRequest);
  vi.stubGlobal(
    'fetch',
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new PageRequest(input, init);
      const { pathname, search } = new URL(request.url);
      const custom = respond?.(pathname);
      if (custom) {
        return custom;
      }
      try {
        return await device.fetch(pathname + search, {
          method: request.method,
          headers: request.headers,
          body: (await request.text()) || undefined,
        });
      } catch (error) {
        if (error instanceof HttpError) {
          return error.response;
        }
        throw error;
      }
    },
  );
  session.set(user);
}

const setOnline = (onLine: boolean) => vi.stubGlobal('navigator', { onLine });

function collectLostTrips() {
  const lost = new Set<string>();
  onTestFinished(
    onSyncProblem((problem) => {
      if (problem.type === 'noAccess') {
        lost.add(problem.tripId);
      }
    }),
  );
  return lost;
}

const newTrip = {
  name: 'To the top',
  destination: '',
  startsOn: null,
  endsOn: null,
  items: [],
};

test(
  'a trip that is deleted offline is deleted for all',
  isolate.transaction(async () => {
    const app = await createApp();
    const user = await createUser();
    const device = await app.open(user);
    switchTo(app.url, device, user);

    const tripId = await createTrip(newTrip);
    await syncEverything();

    expect(trips.get()).toEqual([expect.objectContaining({ id: tripId })]);
    expect(await countUnsent()).toBe(0);

    setOnline(false);
    await deleteTrip(tripId);
    await syncEverything();

    // Logging out now warns
    expect(await countUnsent()).toBe(1);

    setOnline(true);
    await syncEverything();

    expect(trips.get()).toEqual([]);
    await expect(await device.get('/api/v1/trips')).toMatchResponse(200, []);
  }),
);

test(
  'a trip that is made and deleted offline does not stay',
  isolate.transaction(async () => {
    const app = await createApp();
    const user = await createUser();
    switchTo(app.url, await app.open(user), user);
    const lostTrips = collectLostTrips();

    setOnline(false);
    const tripId = await createTrip(newTrip);
    await deleteTrip(tripId);

    setOnline(true);
    await syncEverything();

    expect(lostTrips).toContain(tripId);

    // Not something to tell the user, who deleted it
    expect(await forgetIfGone(tripId)).toBeUndefined();
    expect(trips.get()).toEqual([]);
    expect(await indexedDBStore('sekk').keys()).toEqual([]);
  }),
);

test(
  'the trip is forgotten when the user is removed, also with unsent changes',
  isolate.transaction(async () => {
    const app = await createApp();
    const ola = await createUser('Ola');
    const kari = await createUser('Kari');
    const owner = await app.open(ola);
    const member = await app.open(kari);
    const lostTrips = collectLostTrips();

    switchTo(app.url, owner, ola);
    const tripId = await createTrip(newTrip);
    await syncEverything();
    await join(owner, tripId, member);

    trips.clear();
    await sync.clear();
    switchTo(app.url, member, kari);
    await syncEverything();
    await owner.delete(`/api/v1/trips/${tripId}/members/${kari.id}`);
    await sync.update(tripId, 'trips', tripId, { name: 'Not for me' });

    await syncEverything();

    expect(lostTrips).toContain(tripId);
    expect(await forgetIfGone(tripId)).toMatchObject({ id: tripId });

    await syncEverything();

    expect(trips.get()).toEqual([]);

    // The changes are sent if they join again
    expect(sync.status(tripId).pending).toBe(1);

    await join(owner, tripId, member);
    await syncJoinedTrip(tripId);

    expect(trips.get()).toEqual([expect.objectContaining({ id: tripId })]);
    expect(sync.status(tripId).pending).toBe(0);
    expect(sync.get(tripId, 'trips', tripId)).toMatchObject({
      name: 'Not for me',
    });
  }),
);

/** Makes this the device of Kari, with a trip that Ola removed them from. */
async function loseTrip() {
  const app = await createApp();
  const ola = await createUser('Ola');
  const kari = await createUser('Kari');
  const owner = await app.open(ola);
  const member = await app.open(kari);

  switchTo(app.url, owner, ola);
  const tripId = await createTrip(newTrip);
  await syncEverything();
  await join(owner, tripId, member);

  trips.clear();
  await sync.clear();
  switchTo(app.url, member, kari);
  const ownTripId = await createTrip(newTrip);
  await syncEverything();

  expect(await indexedDBStore('sekk').keys()).toEqual(
    [tripId, ownTripId].sort(),
  );

  await owner.delete(`/api/v1/trips/${tripId}/members/${kari.id}`);
  return { tripId, ownTripId, device: member };
}

test(
  'a trip that is gone from the list is removed from the device',
  isolate.transaction(async () => {
    const { ownTripId } = await loseTrip();

    await refreshTrips();

    expect(trips.get()).toEqual([expect.objectContaining({ id: ownTripId })]);
    expect(await indexedDBStore('sekk').keys()).toEqual([ownTripId]);
  }),
);

test(
  'a trip that can not be synced any more is removed from the device',
  isolate.transaction(async () => {
    const { tripId, ownTripId } = await loseTrip();

    // The app tells the user about this one
    expect(await forgetIfGone(tripId)).toMatchObject({ id: tripId });
    expect(trips.get()).toEqual([expect.objectContaining({ id: ownTripId })]);
    expect(await indexedDBStore('sekk').keys()).toEqual([ownTripId]);
  }),
);

test(
  'a trip that can not be removed from the device is tried again',
  isolate.transaction(async () => {
    const { tripId, ownTripId, device } = await loseTrip();
    // Made on another device
    const newTripId = crypto.randomUUID();
    const { items: _, ...trip } = newTrip;

    await expect(
      await device.post(`/api/v1/sync/${newTripId}`, [
        {
          operationId: crypto.randomUUID(),
          entity: 'trips',
          id: newTripId,
          op: 'insert',
          data: trip,
        },
      ]),
    ).toMatchResponse(200);

    // The trips have no order here: all are made in one transaction
    const listIds = () =>
      trips
        .get()
        .map(({ id }) => id)
        .sort();
    const error = new Error('No disk');
    const clear = vi.spyOn(sync, 'clear').mockRejectedValueOnce(error);
    const log = vi.spyOn(console, 'error').mockReturnValue();
    onTestFinished(() => {
      clear.mockRestore();
      log.mockRestore();
    });

    await syncEverything();

    // The new trip is there all the same, with its rows
    expect(listIds()).toEqual([ownTripId, newTripId, tripId].sort());
    expect(sync.get(newTripId, 'trips', newTripId)).toMatchObject(trip);
    expect(log).toHaveBeenCalledExactlyOnceWith(expect.any(String), error);

    await refreshTrips();

    expect(listIds()).toEqual([ownTripId, newTripId].sort());
    expect(await indexedDBStore('sekk').keys()).toEqual(listIds());
  }),
);

/** Runs `action` when the server has made the list, before the device gets it. */
function beforeList(action: () => Promise<unknown>) {
  const deviceFetch = fetch;
  vi.stubGlobal('fetch', async (...args: Parameters<typeof fetch>) => {
    const [input] = args;
    const url = input instanceof Request ? input.url : String(input);
    const response = await deviceFetch(...args);
    if (url.endsWith('/api/v1/trips')) {
      await action();
    }
    return response;
  });
}

test(
  'a lost trip that is changed while the server answers is kept',
  isolate.transaction(async () => {
    const { tripId } = await loseTrip();
    beforeList(() =>
      sync.update(tripId, 'trips', tripId, { name: 'Not for me' }),
    );

    await refreshTrips();

    expect(trips.get().map((trip) => trip.id)).toContain(tripId);
    expect(sync.status(tripId).pending).toBe(1);
  }),
);

test(
  'a trip that is sent while the server answers is kept',
  isolate.transaction(async () => {
    const app = await createApp();
    const user = await createUser();
    switchTo(app.url, await app.open(user), user);
    const tripId = await createTrip(newTrip);

    const send = vi.fn(() => sync.sync(tripId));
    beforeList(send);

    await refreshTrips();

    expect(send).toHaveBeenCalledOnce();
    expect(await countUnsent()).toBe(0);
    expect(trips.get()).toEqual([expect.objectContaining({ id: tripId })]);
    expect(sync.get(tripId, 'trips', tripId)).toBeDefined();
  }),
);

test(
  'a trip that can not be read from the device is kept',
  isolate.transaction(async () => {
    const app = await createApp();
    const user = await createUser();
    switchTo(app.url, await app.open(user), user);
    setOnline(false);
    const tripId = await createTrip(newTrip);
    setOnline(true);

    // The app is opened again, and has nothing in memory
    vi.resetModules();
    const fresh = await import('../frontend/trips.js');
    const read = vi
      .spyOn(IDBObjectStore.prototype, 'get')
      .mockImplementation(() => {
        throw new Error('No disk');
      });
    onTestFinished(() => read.mockRestore());

    await fresh.refreshTrips();

    expect(await fresh.forgetIfGone(tripId)).toBeUndefined();
    expect(read).toHaveBeenCalled();

    read.mockRestore();

    expect(trips.get()).toEqual([expect.objectContaining({ id: tripId })]);
    expect(await indexedDBStore('sekk').keys()).toEqual([tripId]);
    expect(await fresh.countUnsent()).toBe(1);
  }),
);

test(
  'a 404 alone does not make it forget a trip',
  isolate.transaction(async () => {
    const app = await createApp();
    const user = await createUser();
    switchTo(app.url, await app.open(user), user);
    const tripId = await createTrip(newTrip);
    await syncEverything();

    expect(await forgetIfGone(tripId)).toBeUndefined();
    expect(trips.get()).toHaveLength(1);
  }),
);

test(
  'a trip that is never sent is kept when the server answers 404',
  isolate.transaction(async () => {
    const app = await createApp();
    const user = await createUser();
    const device = await app.open(user);
    switchTo(app.url, device, user);
    const lostTrips = collectLostTrips();

    // A server from before, during a deploy
    respond = (path) =>
      path.includes('/sync/') ? new Response(null, { status: 404 }) : undefined;
    const tripId = await createTrip(newTrip);
    await syncEverything();

    expect(lostTrips).toContain(tripId);
    expect(await forgetIfGone(tripId)).toBeUndefined();
    expect(await countUnsent()).toBe(1);

    respond = undefined;
    await syncEverything();

    expect(await countUnsent()).toBe(0);
    await expect(await device.get('/api/v1/trips')).toMatchResponse(200, [
      expect.objectContaining({ id: tripId }),
    ]);
  }),
);

test(
  'trips kept in localStorage by the app before are moved to IndexedDB',
  isolate.transaction(async () => {
    const app = await createApp();
    const user = await createUser();
    const device = await app.open(user);
    switchTo(app.url, device, user);

    // Made offline, before the app kept trips in IndexedDB
    setOnline(false);
    const before = createSyncClient<Entities>({
      name: 'sekk',
      url: '/api/v1/sync',
      events: false,
    });
    const tripId = crypto.randomUUID();
    const { items: _, ...trip } = newTrip;
    await before.insert(tripId, 'trips', { id: tripId, ...trip });
    const old = localStorageStore('sekk');

    expect(old.keys()).toEqual([tripId]);

    await sync.load(tripId);

    expect(sync.get(tripId, 'trips', tripId)).toMatchObject(trip);
    expect(sync.status(tripId).pending).toBe(1);

    setOnline(true);
    await sync.sync(tripId);

    await expect(await device.get('/api/v1/trips')).toMatchResponse(200, [
      expect.objectContaining({ id: tripId }),
    ]);
    expect(await indexedDBStore('sekk').keys()).toEqual([tripId]);
    expect(old.keys()).toEqual([]);
  }),
);

test(
  'the device is only cleared when the server has logged out',
  isolate.transaction(async () => {
    const app = await createApp();
    const user = await createUser();
    switchTo(app.url, await app.open(user), user);
    await createTrip(newTrip);

    respond = (path) =>
      path.endsWith('/logout')
        ? new Response(null, { status: 500 })
        : undefined;
    const error = await logOut().catch((reason: unknown) => reason);

    expect(getErrorMessage(error)).toBe('Something went wrong');

    // The same when it can not even get a CSRF token
    vi.resetModules();
    const fresh = await import('../frontend/api.js');
    respond = () => new Response(null, { status: 500 });
    const csrfError = await fresh
      .csrfFetch('/api/v1/auth/logout', { method: 'POST' })
      .catch((reason: unknown) => reason);

    expect(fresh.getErrorMessage(csrfError)).toBe('Something went wrong');
    expect(session.get()).toEqual(user);
    expect(trips.get()).toHaveLength(1);

    respond = (path) =>
      path.endsWith('/logout')
        ? new Response(null, { status: 204 })
        : undefined;
    await logOut();

    expect(session.get()).toBeNull();
    expect(localStorage.length).toBe(0);
    expect(await indexedDBStore('sekk').keys()).toEqual([]);
  }),
);
