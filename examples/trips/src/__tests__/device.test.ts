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
  syncEverything,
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
function use(url: string, device: Device, user: User) {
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
    use(app.url, device, user);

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
    use(app.url, await app.open(user), user);
    const lostTrips = collectLostTrips();

    setOnline(false);
    const tripId = await createTrip(newTrip);
    await deleteTrip(tripId);

    setOnline(true);
    await syncEverything();

    expect(lostTrips).toContain(tripId);

    await forgetIfGone(tripId);

    expect(trips.get()).toEqual([]);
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

    use(app.url, owner, ola);
    const tripId = await createTrip(newTrip);
    await syncEverything();
    await join(owner, tripId, member);

    trips.clear();
    await sync.clear();
    use(app.url, member, kari);
    await syncEverything();
    await owner.delete(`/api/v1/trips/${tripId}/members/${kari.id}`);
    await sync.update(tripId, 'trips', tripId, { name: 'Not for me' });

    await syncEverything();

    expect(lostTrips).toContain(tripId);
    expect(await forgetIfGone(tripId)).toMatchObject({ id: tripId });

    await syncEverything();

    expect(trips.get()).toEqual([]);
  }),
);

test(
  'a 404 alone does not make it forget a trip',
  isolate.transaction(async () => {
    const app = await createApp();
    const user = await createUser();
    use(app.url, await app.open(user), user);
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
    use(app.url, device, user);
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
    use(app.url, device, user);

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
    use(app.url, await app.open(user), user);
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
