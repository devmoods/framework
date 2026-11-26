import { forceCloseDatabase, IDBFactory } from 'fake-indexeddb';

import { createTestClient, stubBrowser } from './browser.js';
import { createTestEngine, id, postgres, serve } from './utils.js';

import {
  fromStore,
  indexedDBStore,
  localStorageStore,
  type SyncStore,
} from '../client.js';

let server: Awaited<ReturnType<typeof serve>>;

beforeAll(async () => {
  server = await serve(createTestEngine());
});

afterAll(async () => {
  await server.close();
  await postgres.end();
});

beforeEach(() => {
  // Edits schedule a sync. Tests sync explicitly instead.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});

afterEach(() => {
  vi.useRealTimers();
});

/** A fresh IndexedDB, as in a new browser profile. */
function stubIndexedDB() {
  const factory = new IDBFactory();
  vi.stubGlobal('indexedDB', factory);
  return factory;
}

/** A tab of the app, with its own connection to the database. */
const tab = (name = 'alice', user = 'alice') =>
  createTestClient({
    name,
    user,
    url: server.url,
    store: indexedDBStore(name),
  });

/** Waits until the client has read the space from the store. */
async function loaded(client: ReturnType<typeof tab>, spaceId: string) {
  const changed = new Promise<void>((resolve) => {
    const unsubscribe = client.subscribe(spaceId, () => {
      unsubscribe();
      resolve();
    });
  });
  client.rows(spaceId, 'projects');
  await changed;
}

test('with IndexedDB, edits sync and are kept across reloads', async () => {
  stubBrowser();
  stubIndexedDB();
  const alice = tab();
  const space = id();

  const project = await alice.insert(space, 'projects', { name: 'Home' });
  expect(alice.rows(space, 'projects')).toEqual([project]);
  await alice.sync(space);
  expect(alice.status(space)).toEqual({
    status: 'synced',
    pending: 0,
    pulled: true,
    loaded: true,
  });
  const cabin = await alice.insert(space, 'projects', { name: 'Cabin' });
  expect(await tab('bob', 'bob').sync(space)).toBeUndefined();

  // After a reload, the space is empty until it is read.
  const reloaded = tab();
  expect(reloaded.rows(space, 'projects')).toEqual([]);
  expect(reloaded.status(space)).toMatchObject({
    pending: 0,
    pulled: false,
    loaded: false,
  });
  await loaded(reloaded, space);
  expect(reloaded.rows(space, 'projects')).toEqual([project, cabin]);
  expect(reloaded.status(space)).toMatchObject({
    pending: 1,
    pulled: true,
    loaded: true,
  });

  // `load` waits for the read, so `pending` can be trusted.
  const counted = tab();
  await counted.load(space);
  expect(counted.status(space)).toMatchObject({ pending: 1, loaded: true });

  // Unsent edits are sent from a reloaded tab too.
  const other = tab();
  await other.syncPending();
  expect(other.requests.map((request) => request.method)).toEqual([
    'POST',
    'GET',
  ]);
  expect(other.errors).toEqual([]);
});

test('with IndexedDB, other tabs hear of writes and clears', async () => {
  stubBrowser();
  stubIndexedDB();
  const first = tab();
  const second = tab();
  const space = id();
  await loaded(first, space);

  const project = await second.insert(space, 'projects', { name: 'Home' });
  await vi.waitFor(() =>
    expect(first.rows(space, 'projects')).toEqual([project]),
  );

  // A sync that is running in a tab stops when another tab clears the space.
  let release!: () => void;
  first.test.intercept = () =>
    new Promise((resolve) => {
      release = () => resolve(undefined);
    });
  const syncing = first.sync(space);
  await vi.waitFor(() => expect(first.requests).toHaveLength(1));
  await second.clear();
  await vi.waitFor(() => expect(first.rows(space, 'projects')).toEqual([]));
  release();
  await syncing;
  expect(await indexedDBStore('alice').keys()).toEqual([]);
  expect(first.errors).toEqual([]);
});

test('with IndexedDB, clear removes one space or all', async () => {
  stubBrowser();
  stubIndexedDB();
  const alice = tab();
  const [home, cabin, boat] = [id(), id(), id()];
  for (const space of [home, cabin, boat]) {
    await alice.insert(space, 'projects', { name: 'Thing' });
  }
  const store = indexedDBStore('alice');
  await alice.clear(home);
  expect((await store.keys()).sort()).toEqual([cabin, boat].sort());
  expect(alice.rows(home, 'projects')).toEqual([]);

  // Also spaces this tab hasn't read.
  await tab().clear();
  expect(await store.keys()).toEqual([]);
});

test('without BroadcastChannel, other tabs are not told', async () => {
  stubBrowser();
  stubIndexedDB();
  vi.stubGlobal('BroadcastChannel', undefined);
  const first = tab();
  const second = tab();
  const space = id();
  await loaded(first, space);
  await second.insert(space, 'projects', { name: 'Home' });
  await new Promise((resolve) => setImmediate(resolve));
  expect(first.rows(space, 'projects')).toEqual([]);
});

test('a database that is deleted or closed is opened again', async () => {
  stubBrowser();
  const factory = stubIndexedDB();
  const open = vi.spyOn(factory, 'open');
  const alice = tab();
  const space = id();
  await alice.insert(space, 'projects', { name: 'Home' });

  // Site data cleared in another tab.
  await new Promise((resolve, reject) => {
    const request = factory.deleteDatabase('alice:sync');
    request.onsuccess = resolve;
    request.onerror = reject;
  });
  await alice.insert(space, 'projects', { name: 'Cabin' });
  expect(open).toHaveBeenCalledTimes(2);

  // Closed by the browser.
  forceCloseDatabase(open.mock.results[1].value.result);
  await alice.insert(space, 'projects', { name: 'Boat' });
  expect(open).toHaveBeenCalledTimes(3);

  // A write that fails, as when the disk is full.
  const db: IDBDatabase = open.mock.results[2].value.result;
  const transaction = db.transaction.bind(db);
  vi.spyOn(db, 'transaction').mockImplementationOnce((...args) => {
    const started = transaction(...args);
    queueMicrotask(() =>
      (started as unknown as { _abort(name: string): void })._abort(
        'QuotaExceededError',
      ),
    );
    return started;
  });
  await expect(
    alice.insert(space, 'projects', { name: 'Barn' }),
  ).rejects.toMatchObject({ name: 'QuotaExceededError' });
  // Home went with the deleted database.
  expect(alice.rows(space, 'projects').map((row) => row.name)).toEqual([
    'Cabin',
    'Boat',
  ]);
});

test('a database that fails to open is reported, and tried again', async () => {
  stubBrowser();
  const factory = stubIndexedDB();
  // A newer version of the database than the client knows.
  await new Promise((resolve) => {
    factory.open('alice:sync', 2).onsuccess = (event) => {
      (event.target as IDBOpenDBRequest).result.close();
      resolve(undefined);
    };
  });
  const alice = tab();
  const space = id();
  expect(alice.rows(space, 'projects')).toEqual([]);
  await vi.waitFor(() =>
    expect(alice.errors).toEqual([
      expect.objectContaining({ name: 'VersionError' }),
    ]),
  );
  expect(alice.rows(space, 'projects')).toEqual([]);
  await vi.waitFor(() => expect(alice.errors).toHaveLength(2));
});

test('a write that read the space before clear does not bring it back', async () => {
  stubBrowser();
  const values = new Map<string, unknown>();
  let release!: () => void;
  let held: Promise<void> | undefined;
  const store: SyncStore = {
    get: async (spaceId) => structuredClone(values.get(spaceId)),
    async set(spaceId, value) {
      await held;
      values.set(spaceId, structuredClone(value));
    },
    delete: async (spaceId) => {
      values.delete(spaceId);
    },
    async keys() {
      await new Promise((resolve) => setImmediate(resolve));
      return [...values.keys()];
    },
  };
  const alice = createTestClient({ name: 'alice', url: server.url, store });
  const space = id();
  await alice.insert(space, 'projects', { name: 'Home' });

  // An edit that has read the space, and is writing it, when it is cleared.
  held = new Promise((resolve) => {
    release = resolve;
  });
  const writing = alice.insert(space, 'projects', { name: 'Cabin' });
  await vi.waitFor(() => expect(values.size).toBe(1));
  await new Promise((resolve) => setImmediate(resolve));
  const clearing = alice.clear(space);
  await new Promise((resolve) => setImmediate(resolve));
  expect(values.size).toBe(0);
  release();
  await Promise.all([writing, clearing]);
  expect(values.size).toBe(0);
  expect(alice.rows(space, 'projects')).toEqual([]);

  // The next user's edits, asked for after clear, are kept. Also when all
  // spaces are cleared, and finding them takes a while.
  held = undefined;
  for (const clear of [() => alice.clear(space), () => alice.clear()]) {
    alice.rows(space, 'projects');
    const cleared = clear();
    const project = await alice.insert(space, 'projects', { name: 'Boat' });
    await cleared;
    expect(alice.rows(space, 'projects')).toEqual([project]);
    expect(values.size).toBe(1);
  }
});

test('a read that a write overtakes ends with the written copy', async () => {
  stubBrowser();
  const values = new Map<string, unknown>();
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let reads = 0;
  const store: SyncStore = {
    async get(spaceId) {
      if (reads++ === 0) {
        await held;
      }
      return structuredClone(values.get(spaceId));
    },
    set: async (spaceId, value) => {
      values.set(spaceId, structuredClone(value));
    },
    delete: async (spaceId) => {
      values.delete(spaceId);
    },
    keys: async () => [...values.keys()],
  };
  const alice = createTestClient({ name: 'alice', url: server.url, store });
  const space = id();
  const listener = vi.fn();
  alice.subscribe(space, listener);

  alice.rows(space, 'projects');
  const project = await alice.insert(space, 'projects', { name: 'Home' });
  expect(alice.rows(space, 'projects')).toEqual([project]);
  release();
  await new Promise((resolve) => setImmediate(resolve));
  expect(alice.rows(space, 'projects')).toEqual([project]);
  expect(listener).toHaveBeenCalledTimes(1);
});

test('a store that fails is reported, and nothing is sent', async () => {
  const browser = stubBrowser();
  const broken: SyncStore = {
    get: () => Promise.reject(new Error('Broken')),
    set: () => Promise.reject(new Error('Broken')),
    delete: () => Promise.reject(new Error('Broken')),
    keys: () => Promise.reject(new Error('Broken')),
  };
  const alice = createTestClient({
    name: 'alice',
    url: server.url,
    store: broken,
  });
  const space = id();
  expect(alice.rows(space, 'projects')).toEqual([]);
  await vi.waitFor(() => expect(alice.errors).toEqual([new Error('Broken')]));
  await expect(
    alice.insert(space, 'projects', { name: 'Home' }),
  ).rejects.toThrow('Broken');
  // Reported by the sync, and by the read after it.
  await alice.sync(space);
  expect(alice.errors).toHaveLength(3);
  await expect(alice.syncPending()).rejects.toThrow('Broken');
  await expect(alice.clear()).rejects.toThrow('Broken');

  // In the background, the error shows when spaces are read.
  browser.setOnline(false);
  browser.setOnline(true);
  alice.connect(space)();
  await new Promise((resolve) => setImmediate(resolve));
  expect(alice.requests).toEqual([]);
});

test('a space in another store is brought in with its unsent edits', async () => {
  const browser = stubBrowser();
  stubIndexedDB();
  const old = createTestClient({ name: 'alice', url: server.url });
  const space = id();
  const home = await old.insert(space, 'projects', { name: 'Home' });
  await old.sync(space);
  const cabin = await old.insert(space, 'projects', { name: 'Cabin' });

  const moved = createTestClient({
    name: 'alice',
    url: server.url,
    store: indexedDBStore('alice'),
    migrate: fromStore(localStorageStore('alice')),
  });
  await loaded(moved, space);
  expect(moved.rows(space, 'projects')).toEqual([home, cabin]);
  expect(moved.status(space)).toMatchObject({ pending: 1, pulled: true });
  await vi.waitFor(() => expect(browser.storage.values.size).toBe(0));

  await moved.sync(space);
  expect(moved.requests.map((request) => request.url.search)).toEqual([
    '',
    '?since=0',
  ]);
  expect(moved.rows(space, 'projects')).toEqual([home, cabin]);
  expect(moved.status(space).pending).toBe(0);

  // Spaces not brought in yet are sent and cleared too.
  const other = id();
  const boat = await old.insert(other, 'projects', { name: 'Boat' });
  await moved.syncPending();
  expect(moved.requests.at(-2)!.body).toEqual([
    expect.objectContaining({ id: boat.id }),
  ]);
  await old.insert(other, 'projects', { name: 'Barn' });
  await moved.clear();
  expect(browser.storage.values.size).toBe(0);
  expect(await indexedDBStore('alice').keys()).toEqual([]);

  // A space read from the old store, but not written to the new one yet.
  const unsaved = id();
  await old.insert(unsaved, 'projects', { name: 'Shed' });
  const offline = createTestClient({
    name: 'alice',
    url: server.url,
    store: {
      ...indexedDBStore('alice'),
      // Nothing is written, e.g. because the device is offline.
      set: () => Promise.reject(new Error('Not now')),
    },
    migrate: fromStore(localStorageStore('alice')),
  });
  await loaded(offline, unsaved);
  expect(offline.rows(unsaved, 'projects')).toHaveLength(1);
  await offline.clear();
  expect(browser.storage.values.size).toBe(0);

  // Broken copies bring in nothing.
  for (const value of ['null', '{}', '{"rows":{"projects":null}}']) {
    browser.storage.setItem(`alice:sync:${space}`, value);
    expect(fromStore(localStorageStore('alice')).read(space)).toEqual({
      pulled: false,
      rows: value.includes('rows') ? { projects: [] } : {},
      outbox: [],
    });
  }
});
