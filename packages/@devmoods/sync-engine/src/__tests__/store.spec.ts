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

test('with IndexedDB, a closed client lets go of the database and other tabs', async () => {
  stubBrowser();
  const factory = stubIndexedDB();
  const open = vi.spyOn(factory, 'open');
  const close = vi.spyOn(BroadcastChannel.prototype, 'close');
  const first = tab();
  const second = tab();
  const space = id();
  await loaded(first, space);

  // At once twice: both wait for the store.
  const closing = first.close();

  expect(first.close()).toBe(closing);

  await closing;

  expect(close).toHaveBeenCalledTimes(1);

  const db: IDBDatabase = await open.mock.results[0].value.result;

  expect(() => db.transaction('spaces')).toThrow(
    expect.objectContaining({ name: 'InvalidStateError' }),
  );

  // Closing again does nothing.
  await first.close();

  expect(close).toHaveBeenCalledTimes(1);

  await second.insert(space, 'projects', { name: 'Home' });
  await new Promise((resolve) => setImmediate(resolve));

  expect(first.rows(space, 'projects')).toEqual([]);

  // Close `second` before running timers so its scheduled sync does not race
  // with `next` or leak BroadcastChannel messages into the following test.
  await second.close();

  // Edits still work on this device, and wait for the next client.
  await first.insert(space, 'projects', { name: 'Cabin' });
  await vi.runAllTimersAsync();

  expect(first.requests).toEqual([]);

  const next = tab();
  await next.load(space);

  expect(next.status(space)).toMatchObject({ pending: 2 });

  await next.close();
});

test('with IndexedDB, a store shared by clients keeps hearing other tabs when one closes', async () => {
  stubBrowser();
  stubIndexedDB();
  const store = indexedDBStore('alice');
  const shared = () =>
    createTestClient({ name: 'alice', url: server.url, store });
  const old = shared();
  const current = shared();
  const other = tab();
  const space = id();
  await loaded(current, space);

  // E.g. an effect cleanup that runs after the next render.
  await old.close();
  const project = await other.insert(space, 'projects', { name: 'Home' });
  await vi.waitFor(() =>
    expect(current.rows(space, 'projects')).toEqual([project]),
  );

  // The last one to close closes the channel. Writes after that tell other
  // tabs on a channel they don't keep open.
  const posted = vi.spyOn(BroadcastChannel.prototype, 'postMessage');
  const closed = vi.spyOn(BroadcastChannel.prototype, 'close');
  await current.close();

  expect(closed).toHaveBeenCalledTimes(1);

  await current.insert(space, 'projects', { name: 'Cabin' });
  await vi.waitFor(() => expect(other.rows(space, 'projects')).toHaveLength(2));

  expect(posted.mock.contexts).toHaveLength(1);
  expect(closed.mock.contexts).toContain(posted.mock.contexts[0]);

  await other.close();
});

test('with IndexedDB, a listener that throws does not stop the others', async () => {
  stubBrowser();
  stubIndexedDB();
  const reported: unknown[] = [];
  const queue = queueMicrotask;
  vi.spyOn(globalThis, 'queueMicrotask').mockImplementation((callback) =>
    queue(() => {
      try {
        callback();
      } catch (error) {
        reported.push(error);
      }
    }),
  );
  const store = indexedDBStore('alice');
  const broken = new Error('Broken listener');
  const stops = [
    store.subscribe!(() => {
      throw broken;
    }),
  ];
  const heard = vi.fn();
  stops.push(store.subscribe!(heard));

  await indexedDBStore('alice').set('home', {});
  await vi.waitFor(() => expect(heard).toHaveBeenCalledWith('home'));
  await vi.waitFor(() => expect(reported).toEqual([broken]));
  stops.forEach((stop) => stop?.());
});

test('indexedDBStore can be closed before it is opened, or when opening failed', async () => {
  stubBrowser();
  const factory = stubIndexedDB();
  const store = indexedDBStore('unopened');
  await store.close!();

  vi.spyOn(factory, 'open').mockImplementationOnce(() => {
    const request = {} as IDBOpenDBRequest;
    queueMicrotask(() =>
      Object.assign(request, { error: new Error('Blocked') }).onerror!(
        new Event('error'),
      ),
    );
    return request;
  });
  const failed = store.keys();
  await store.close!();

  await expect(failed).rejects.toThrow('Blocked');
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

test('localStorageStore ignores storage events from other storage areas', async () => {
  const browser = stubBrowser();
  const alice = createTestClient({ name: 'alice', url: server.url });
  const space = id();
  const listener = vi.fn();
  alice.subscribe(space, listener);
  alice.rows(space, 'projects');

  browser.window.dispatchEvent(
    Object.assign(new Event('storage'), {
      key: `alice:sync:${space}`,
      storageArea: {},
    }),
  );

  expect(listener).not.toHaveBeenCalled();

  browser.window.dispatchEvent(
    Object.assign(new Event('storage'), {
      key: `alice:sync:${space}`,
      storageArea: browser.storage,
    }),
  );

  expect(listener).toHaveBeenCalledTimes(1);
});

test('a closed client no longer hears of writes in other tabs', async () => {
  const browser = stubBrowser();
  const alice = createTestClient({ name: 'alice', url: server.url });
  const space = id();
  const listener = vi.fn();
  alice.subscribe(space, listener);
  alice.rows(space, 'projects');

  await alice.close();
  browser.storageEvent(`alice:sync:${space}`);
  browser.storageEvent(null);

  expect(listener).not.toHaveBeenCalled();
});

test('localStorageStore has nothing to subscribe to outside a browser', () => {
  expect(localStorageStore('server').subscribe!(() => {})).toBeUndefined();
});

test('indexedDBStore recovers from InvalidStateError and handles null abort errors', async () => {
  stubBrowser();
  const factory = stubIndexedDB();
  const open = vi.spyOn(factory, 'open');
  const store = indexedDBStore('recover');

  await store.set('s1', { v: 1 });
  const db1: IDBDatabase = open.mock.results[0].value.result;
  // Simulate Safari/WebKit closing a DB before onclose fires.
  vi.spyOn(db1, 'transaction').mockImplementationOnce(() => {
    throw new DOMException(
      'The database connection is closing',
      'InvalidStateError',
    );
  });

  expect(await store.get('s1')).toEqual({ v: 1 });
  expect(open).toHaveBeenCalledTimes(2);

  // A late onclose on the old DB must not clear the newly opened connection.
  forceCloseDatabase(db1);

  expect(await store.get('s1')).toEqual({ v: 1 });
  expect(open).toHaveBeenCalledTimes(2);

  // Manual abort with transaction.error === null rejects with an Error.
  const db2: IDBDatabase = open.mock.results[1].value.result;
  const origTransaction = db2.transaction.bind(db2);
  vi.spyOn(db2, 'transaction').mockImplementationOnce((...args) => {
    const tx = origTransaction(...args);
    queueMicrotask(() => {
      Object.defineProperty(tx, 'error', { value: null, configurable: true });
      tx.onabort?.(new Event('abort'));
    });
    return tx;
  });

  await expect(store.set('s1', { v: 2 })).rejects.toThrow(
    'IndexedDB transaction aborted',
  );
});

test('cross-tab async reloads do not flicker, ignore untracked spaces, and survive read errors', async () => {
  stubBrowser();
  let notifyTab!: (spaceId?: string) => void;
  const values = new Map<string, unknown>();
  let holdRead: Promise<void> | undefined;
  let releaseRead!: () => void;
  let failRead = false;
  let getCount = 0;
  const store: SyncStore = {
    async get(spaceId) {
      getCount += 1;
      if (holdRead) {
        await holdRead;
      }
      if (failRead) {
        throw new Error('Transient read error');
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
    subscribe(listener) {
      notifyTab = listener;
    },
  };
  const alice = createTestClient({ name: 'alice', url: server.url, store });
  const space = id();
  const untracked = id();
  const project = await alice.insert(space, 'projects', { name: 'Home' });

  // Events for spaces this tab isn't tracking are ignored without reading.
  const beforeUntracked = getCount;
  notifyTab(untracked);
  await new Promise((resolve) => setImmediate(resolve));

  expect(getCount).toBe(beforeUntracked);

  // While reloading a tracked space, cached rows and loaded status do not flicker.
  holdRead = new Promise((resolve) => {
    releaseRead = resolve;
  });
  notifyTab(space);

  expect(alice.rows(space, 'projects')).toEqual([project]);
  expect(alice.status(space)).toMatchObject({ loaded: true, pending: 1 });

  releaseRead();
  holdRead = undefined;
  await alice.load(space);

  // A transient read error during cross-tab reload does not kill a running sync.
  let releaseSync!: () => void;
  alice.test.intercept = () =>
    new Promise((resolve) => {
      releaseSync = () => resolve(undefined);
    });
  const syncing = alice.sync(space);
  await vi.waitFor(() => expect(alice.requests).toHaveLength(1));
  failRead = true;
  notifyTab(space);
  await vi.waitFor(() => expect(alice.errors).toHaveLength(1));

  expect(alice.status(space).status).toBe('syncing');

  failRead = false;
  alice.test.intercept = undefined;
  releaseSync();
  await syncing;

  expect(alice.status(space)).toMatchObject({ status: 'synced', pending: 0 });
});

test('a slow unlocked clear delete cannot wipe out a subsequent insert, and clear handles store failures cleanly', async () => {
  stubBrowser();
  const values = new Map<string, unknown>();
  let releaseFirstDelete!: () => void;
  let deletes = 0;
  const store: SyncStore = {
    get: async (spaceId) => structuredClone(values.get(spaceId)),
    set: async (spaceId, value) => {
      values.set(spaceId, structuredClone(value));
    },
    async delete(spaceId) {
      if (deletes++ === 0) {
        await new Promise<void>((resolve) => {
          releaseFirstDelete = resolve;
        });
      }
      values.delete(spaceId);
    },
    keys: async () => [...values.keys()],
  };
  const alice = createTestClient({ name: 'alice', url: server.url, store });
  const space = id();
  await alice.insert(space, 'projects', { name: 'Old' });

  const clearing = alice.clear(space);
  const inserting = alice.insert(space, 'projects', { name: 'New' });
  // Release the slow unlocked delete after insert is already queued.
  await new Promise((resolve) => setImmediate(resolve));
  releaseFirstDelete();
  const project = await inserting;
  await clearing;

  expect(alice.rows(space, 'projects')).toEqual([project]);
  expect(values.size).toBe(1);

  // A failing read overtaken by a clear or write does not corrupt newer loads.
  let rejectRead!: (error: Error) => void;
  let reads = 0;
  const failingReadStore: SyncStore = {
    get: (spaceId) =>
      reads++ === 0
        ? new Promise((_, reject) => {
            rejectRead = reject;
          })
        : Promise.resolve(structuredClone(values.get(spaceId))),
    set: async (spaceId, value) => {
      values.set(spaceId, structuredClone(value));
    },
    delete: async (spaceId) => {
      values.delete(spaceId);
    },
    keys: async () => [...values.keys()],
  };
  const bob = createTestClient({
    name: 'bob',
    url: server.url,
    store: failingReadStore,
  });
  const other = id();
  const readPromise = bob.load(other);
  await bob.clear(other);
  rejectRead(new Error('Stale read failed'));
  await readPromise;

  expect(bob.errors).toEqual([new Error('Stale read failed')]);

  // A read overtaken by clear returns empty without restarting load.
  let resolveRead!: (value: unknown) => void;
  reads = 0;
  const clearedReadStore: SyncStore = {
    ...failingReadStore,
    get: () =>
      new Promise((resolve) => {
        resolveRead = resolve;
      }),
  };
  const carol = createTestClient({
    name: 'carol',
    url: server.url,
    store: clearedReadStore,
  });
  const pendingLoad = carol.load(other);
  const clearDone = carol.clear(other);
  resolveRead(undefined);
  await Promise.all([pendingLoad, clearDone]);

  // When keys() rejects while spaces are tracked, locked deletes don't leak unhandled rejections.
  const brokenClearStore: SyncStore = {
    get: () => Promise.resolve(undefined),
    set: () => Promise.resolve(),
    delete: () => Promise.reject(new Error('Delete failed')),
    keys: () => Promise.reject(new Error('Keys failed')),
  };
  const dave = createTestClient({
    name: 'dave',
    url: server.url,
    store: brokenClearStore,
  });
  dave.subscribe(other, () => {});

  await expect(dave.clear()).rejects.toThrow('Keys failed');
  await expect(dave.clear(other)).rejects.toThrow('Delete failed');
});

test('migrate.remove failures are reported without losing the saved write, and fromStore strips confirmed revisions', async () => {
  const browser = stubBrowser();
  stubIndexedDB();
  const space = id();

  // Simulate an old localStorage copy with a pushed-but-not-yet-pulled edit.
  const old = createTestClient({ name: 'mig', url: server.url });
  const home = await old.insert(space, 'projects', { name: 'Home' });
  const raw = JSON.parse(browser.storage.getItem(`mig:sync:${space}`)!);
  raw.outbox[0].revision = 99;
  browser.storage.setItem(`mig:sync:${space}`, JSON.stringify(raw));

  const moved = createTestClient({
    name: 'mig',
    url: server.url,
    store: indexedDBStore('mig'),
    migrate: fromStore(localStorageStore('mig')),
  });
  await moved.load(space);

  expect(moved.status(space)).toMatchObject({ pending: 1 });

  await moved.syncPending();

  expect(moved.status(space)).toMatchObject({ pending: 0, pulled: true });
  expect(moved.rows(space, 'projects')).toEqual([home]);

  // If migrate.remove throws after store.set succeeds, the write is kept and error reported.
  const space2 = id();
  const removeErr = createTestClient({
    name: 'mig2',
    url: server.url,
    store: indexedDBStore('mig2'),
    migrate: {
      read: () => ({ outbox: [] }),
      remove: () => Promise.reject(new Error('Cannot remove legacy')),
    },
  });
  const cabin = await removeErr.insert(space2, 'projects', { name: 'Cabin' });

  expect(removeErr.rows(space2, 'projects')).toEqual([cabin]);
  expect(removeErr.errors).toEqual([new Error('Cannot remove legacy')]);
});
