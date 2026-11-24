import { randomUUID } from 'node:crypto';

import { testIsolation } from '@devmoods/postgres/vitest';
import { createSyncClient } from '@devmoods/sync-engine/client';

import { createApp, createUser, join, type Device } from './utils.js';

import { seed } from '../api/seed.js';
import { postgres } from '../api/setup.js';
import { type Entities } from '../api/sync.js';

// The real sync client against the real API

const isolate = testIsolation(postgres);

beforeEach(() => {
  const storage = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => void storage.set(key, value),
    removeItem: (key: string) => void storage.delete(key),
    clear: () => storage.clear(),
    key: (index: number) => [...storage.keys()][index] ?? null,
    get length() {
      return storage.size;
    },
  } satisfies Storage);
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
});

function createDevice(device: Device) {
  let isOnline = true;
  const errors: unknown[] = [];
  const rejected: string[] = [];
  const open = () =>
    createSyncClient<Entities>({
      name,
      url: '/api/v1/sync',
      events: false,
      fetch: async (url, init) => {
        if (!isOnline) {
          throw new TypeError('Failed to fetch');
        }
        return device.fetch(url, init);
      },
      onError: (error) => errors.push(error),
      onReject: (_, reason) => rejected.push(reason),
    });
  const name = randomUUID();
  let client = open();
  return {
    get sync() {
      return client;
    },
    errors,
    rejected,
    setOnline(value: boolean) {
      isOnline = value;
    },
    /** Opens the app again. Only what is stored is left. */
    reload() {
      client = open();
    },
  };
}

const trip = {
  name: 'Offline trip',
  destination: '',
  startsOn: '2026-05-01',
  endsOn: '2026-05-03',
};

const item = {
  name: 'Rope',
  category: 'Safety',
  quantity: 1,
  assigneeId: null,
  packed: false,
};

test(
  'a trip that is made offline gets to the others',
  isolate.transaction(async () => {
    const app = await createApp();
    const owner = await app.open(await createUser());
    const friend = await app.open(await createUser());
    const a = createDevice(owner);
    const b = createDevice(friend);
    const tripId = randomUUID();

    a.setOnline(false);
    await a.sync.mutate(tripId, (tx) => {
      tx.insert('trips', { id: tripId, ...trip });
      tx.insert('items', item);
    });
    await a.sync.sync(tripId);
    expect(a.errors).toEqual([expect.any(TypeError)]);

    a.reload();
    expect(a.sync.get(tripId, 'trips', tripId)).toMatchObject(trip);
    expect(a.sync.status(tripId)).toMatchObject({ pending: 2, pulled: false });

    a.setOnline(true);
    await a.sync.sync(tripId);
    expect(a.sync.status(tripId)).toMatchObject({ pending: 0, pulled: true });

    await join(owner, tripId, friend);
    await b.sync.sync(tripId);
    expect(b.sync.get(tripId, 'trips', tripId)).toEqual({
      id: tripId,
      ...trip,
    });
    expect(b.sync.rows(tripId, 'items')).toEqual([
      { id: expect.any(String), ...item },
    ]);
    expect([...a.rejected, ...b.rejected]).toEqual([]);
  }),
);

test(
  'two people edit the same thing offline, and both edits are kept',
  isolate.transaction(async () => {
    const app = await createApp();
    const owner = await app.open(await createUser());
    const friend = await app.open(await createUser());
    const a = createDevice(owner);
    const b = createDevice(friend);
    const tripId = randomUUID();

    await a.sync.insert(tripId, 'trips', { id: tripId, ...trip });
    const { id } = await a.sync.insert(tripId, 'items', item);
    await a.sync.sync(tripId);
    await join(owner, tripId, friend);
    await b.sync.sync(tripId);

    await a.sync.update(tripId, 'items', id, { packed: true });
    await b.sync.update(tripId, 'items', id, { quantity: 2 });
    for (const device of [b, a, b]) {
      await device.sync.sync(tripId);
    }

    const merged = { id, ...item, packed: true, quantity: 2 };
    expect(a.sync.rows(tripId, 'items')).toEqual([merged]);
    expect(b.sync.rows(tripId, 'items')).toEqual([merged]);
  }),
);

test(
  'the seed is valid',
  isolate.transaction(async () => {
    await expect(seed()).resolves.toBeUndefined();
  }),
);
