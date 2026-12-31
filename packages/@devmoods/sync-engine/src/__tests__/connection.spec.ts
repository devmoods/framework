import { FakeEventSource, stubBrowser, type TestEntities } from './browser.js';

import { createSyncClient, localStorageStore } from '../client.js';

beforeEach(() => {
  vi.useFakeTimers({
    toFake: [
      'setTimeout',
      'clearTimeout',
      'setInterval',
      'clearInterval',
      'Date',
    ],
  });
});

afterEach(() => {
  vi.useRealTimers();
});

/** A client whose server is a stub that counts pulls. */
function setup({ events = false } = {}) {
  const browser = stubBrowser({ locks: false });
  const server = {
    cursor: 5,
    pulls: 0,
    requests: 0,
    fail: false,
    failStatus: 503,
    /** Holds the answers until it resolves. */
    wait: undefined as Promise<void> | undefined,
  };
  const client = createSyncClient<TestEntities>({
    name: 'connection',
    url: '/sync',
    events,
    onError: () => {},
    fetch: async (_input, init) => {
      server.requests += 1;
      await server.wait;
      if (server.fail) {
        return new Response(null, { status: server.failStatus });
      }
      if (init?.method === 'POST') {
        return Response.json({ revision: server.cursor, rejected: [] });
      }
      server.pulls += 1;
      return Response.json({
        changes: [],
        cursor: server.cursor,
        epoch: 0,
        hasMore: false,
      });
    },
  });
  return { browser, server, client };
}

/** Lets pending syncs finish. */
async function settle() {
  for (let index = 0; index < 5; index++) {
    await vi.advanceTimersByTimeAsync(0);
  }
}

const sources = () => FakeEventSource.instances;

test('get and rows share edits in order until another tab writes', () => {
  const browser = stubBrowser();
  let title = 'Milk';
  const taskData = vi.fn(() => ({
    title,
    done: false,
    projectId: 'a',
    dueAt: null,
  }));
  const client = createSyncClient<TestEntities>({
    name: 'test',
    url: '/sync',
    store: {
      ...localStorageStore('test'),
      get: () => ({
        version: 1,
        cursor: 1,
        pulled: true,
        rows: { projects: { a: { id: 'a', name: 'House' } } },
        outbox: [
          {
            operationId: '1',
            entity: 'tasks',
            id: 'a',
            op: 'insert',
            get data() {
              return taskData();
            },
            sent: true,
            revision: 2,
          },
          {
            operationId: '2',
            entity: 'projects',
            id: 'a',
            op: 'update',
            data: { name: 'Home' },
          },
          {
            operationId: '3',
            entity: 'tasks',
            id: 'a',
            op: 'update',
            data: { done: true },
          },
        ],
      }),
    },
  });

  const project = client.get('home', 'projects', 'a');

  expect(project).toEqual({ id: 'a', name: 'Home' });
  expect(taskData).not.toHaveBeenCalled();

  const tasks = client.rows('home', 'tasks');

  expect(tasks).toEqual([
    { id: 'a', title: 'Milk', done: true, projectId: 'a', dueAt: null },
  ]);
  expect(client.get('home', 'tasks', 'a')).toBe(tasks[0]);
  expect(client.rows('home', 'projects')[0]).toBe(project);
  expect(taskData).toHaveBeenCalledTimes(1);

  title = 'Bread';
  browser.storageEvent('test:sync:home');

  expect(client.get('home', 'tasks', 'a')?.title).toBe('Bread');
});

test('status counts edits again when another tab gets a push reply', () => {
  const browser = stubBrowser();
  let confirmed = false;
  let reads = 0;
  const edit = (id: string, revision?: number) => ({
    id,
    operationId: id,
    entity: 'projects',
    op: 'delete',
    sent: true,
    get revision() {
      reads++;
      return revision;
    },
  });
  const client = createSyncClient<TestEntities>({
    name: 'test',
    url: '/sync',
    store: {
      ...localStorageStore('test'),
      get: () => ({
        version: 1,
        cursor: 0,
        pulled: true,
        rows: {},
        outbox: [edit('a', 1), edit('b', confirmed ? 2 : undefined)],
      }),
    },
  });

  expect(client.status('home')).toMatchObject({
    status: 'pending',
    pending: 1,
  });

  browser.setOnline(false);

  expect(client.status('home')).toMatchObject({
    status: 'offline',
    pending: 1,
  });

  // Both edits stay in the outbox until a pull includes them.
  confirmed = true;
  browser.storageEvent('test:sync:home');

  const status = client.status('home');

  expect(status.pending).toBe(0);
  expect(client.status('home')).toBe(status);
  expect(reads).toBeLessThanOrEqual(4);
});

test('status recounts edits when a retained transaction appends one', async () => {
  const { client } = setup();
  const transaction = await client.mutate('home', (tx) => {
    tx.insert('projects', { name: 'House' });
    return tx;
  });

  expect(client.status('home').pending).toBe(1);

  // The write already finished, so this only changes the in-memory outbox.
  transaction.insert('projects', { name: 'Cabin' });

  expect(client.status('home').pending).toBe(2);
});

test('a small push needs no UTF-8 buffer to pick the batch', async () => {
  const { client, server } = setup();
  await client.mutate('home', (tx) => {
    tx.insert('projects', { name: 'House' });
    tx.insert('projects', { name: 'Cabin 🏔️' });
  });
  const encode = vi.spyOn(TextEncoder.prototype, 'encode');

  await client.sync('home');

  expect(server.requests).toBe(2);
  expect(encode).not.toHaveBeenCalledWith(
    expect.stringContaining('"operationId"'),
  );
});

test('a connected space syncs now, on focus, when back online and every 30 seconds', async () => {
  const { browser, server, client } = setup();
  const listener = vi.fn();
  client.subscribe('home', listener);

  const disconnect = client.connect('home');
  await settle();

  expect(server.pulls).toBe(1);

  browser.window.dispatchEvent(new Event('focus'));
  await settle();

  expect(server.pulls).toBe(2);

  // A failure shows until the next sync, but going offline isn't one.
  server.fail = true;
  browser.window.dispatchEvent(new Event('focus'));
  await settle();

  expect(client.status('home').status).toBe('error');

  listener.mockClear();
  browser.setOnline(false);

  expect(listener).toHaveBeenCalled();
  expect(client.status('home').status).toBe('offline');

  browser.window.dispatchEvent(new Event('focus'));
  await settle();

  expect(server.pulls).toBe(2);

  server.fail = false;
  browser.setOnline(true);

  expect(client.status('home').status).toBe('syncing');

  await settle();

  expect(server.pulls).toBe(3);
  expect(client.status('home').status).toBe('synced');

  await vi.advanceTimersByTimeAsync(30_000);
  await settle();

  expect(server.pulls).toBe(4);

  disconnect();
  browser.window.dispatchEvent(new Event('focus'));
  await vi.advanceTimersByTimeAsync(60_000);
  await settle();

  expect(server.pulls).toBe(4);
  expect(sources()).toEqual([]);
});

test('close stops syncing and lets go of the window', async () => {
  const { browser, server, client } = setup({ events: true });
  const removed = vi.spyOn(browser.window, 'removeEventListener');
  const disconnect = client.connect('home');
  await settle();

  expect(server.requests).toBe(1);

  // A sync that is scheduled, and one that is running.
  await client.insert('cabin', 'projects', { name: 'Cabin' });
  let release!: () => void;
  server.wait = new Promise((resolve) => {
    release = resolve;
  });
  const running = client.sync('boat');
  await settle();

  expect(server.requests).toBe(2);

  await client.close();

  expect(sources()).toHaveLength(1);
  expect(sources()[0].readyState).toBe(FakeEventSource.CLOSED);
  expect(removed.mock.calls.map(([type]) => type).sort()).toEqual([
    'focus',
    'offline',
    'online',
    'online',
    // From the store.
    'storage',
  ]);

  release();
  await running;

  expect(client.status('boat').status).toBe('synced');

  // Nothing syncs any more, and nothing new starts.
  browser.window.dispatchEvent(new Event('focus'));
  browser.setOnline(false);
  browser.setOnline(true);
  client.connect('home')();
  disconnect();
  await client.sync('home');
  await client.syncPending();
  await client.insert('cabin', 'projects', { name: 'Shed' });
  await vi.advanceTimersByTimeAsync(60_000);
  await settle();

  expect(server.requests).toBe(2);
  expect(sources()).toHaveLength(1);
  // The edits are kept for the next client.
  expect(client.status('cabin')).toMatchObject({ pending: 2 });
});

test('edits sync after a short pause', async () => {
  const { server, client } = setup();
  await client.insert('home', 'projects', { name: 'Home' });
  await client.insert('home', 'projects', { name: 'Cabin' });
  await vi.advanceTimersByTimeAsync(399);

  expect(server.pulls).toBe(0);

  await vi.advanceTimersByTimeAsync(1);
  await settle();

  expect(server.pulls).toBe(1);
});

test('edits that failed to sync are tried again after the space is closed', async () => {
  const { server, client } = setup();
  server.fail = true;
  // Nothing to send: nothing to try again for.
  client.connect('empty')();
  await settle();
  await vi.advanceTimersByTimeAsync(30_000);

  await client.insert('home', 'projects', { name: 'Home' });
  let disconnect = client.connect('home');
  await vi.advanceTimersByTimeAsync(400);
  await settle();

  expect(client.status('home')).toMatchObject({ status: 'error', pending: 1 });

  disconnect();

  server.fail = false;
  await vi.advanceTimersByTimeAsync(29_999);

  expect(server.pulls).toBe(0);

  await vi.advanceTimersByTimeAsync(1);
  await settle();

  expect(client.status('home')).toMatchObject({ status: 'synced', pending: 0 });

  // An edit about to be sent is not delayed by closing the space.
  server.fail = true;
  disconnect = client.connect('home');
  await settle();
  await client.insert('home', 'projects', { name: 'Cabin' });
  disconnect();
  server.fail = false;
  await vi.advanceTimersByTimeAsync(400);
  await settle();

  expect(client.status('home')).toMatchObject({ status: 'synced', pending: 0 });

  // The server said no: asking again by itself would not help.
  server.fail = true;
  server.failStatus = 403;
  disconnect = client.connect('home');
  await client.insert('home', 'projects', { name: 'Boat' });
  await vi.advanceTimersByTimeAsync(400);
  await settle();
  disconnect();
  server.fail = false;
  await vi.advanceTimersByTimeAsync(60_000);
  await settle();

  expect(client.status('home').pending).toBe(1);
});

test('clear cancels scheduled syncs', async () => {
  const { browser, server, client } = setup();
  await client.insert('home', 'projects', { name: 'Home' });
  void client.clear();
  await vi.advanceTimersByTimeAsync(60_000);
  await settle();

  expect(server.pulls).toBe(0);

  // Cleared in another tab: the sync scheduled here has nothing to send.
  await client.insert('home', 'projects', { name: 'Home' });
  browser.storage.removeItem('connection:sync:home');
  browser.storageEvent('connection:sync:home');
  await vi.advanceTimersByTimeAsync(60_000);
  await settle();

  expect(server.pulls).toBe(0);
});

test('clear of one space cancels only its scheduled sync', async () => {
  const { browser, server, client } = setup();
  await client.insert('left', 'projects', { name: 'Left' });
  await client.insert('kept', 'projects', { name: 'Kept' });
  void client.clear('left');
  await vi.advanceTimersByTimeAsync(60_000);
  await settle();

  expect(server.pulls).toBe(1);
  expect([...browser.storage.values.keys()]).toEqual(['connection:sync:kept']);
});

test('connections to a space are shared', async () => {
  const { client } = setup({ events: true });
  const first = client.connect('home');
  const second = client.connect('home');

  expect(sources()).toHaveLength(1);
  expect(sources()[0].url).toBe('/sync/home/events');
  expect(sources()[0].init).toEqual({ withCredentials: true });

  first();
  first();

  expect(sources()[0].readyState).not.toBe(FakeEventSource.CLOSED);

  second();

  expect(sources()[0].readyState).toBe(FakeEventSource.CLOSED);

  client.connect('home')();

  expect(sources()).toHaveLength(2);
});

test('server events trigger syncs, except for changes the client has', async () => {
  const { server, client } = setup({ events: true });
  client.connect('home');
  await settle();

  expect(server.pulls).toBe(1);

  const [source] = sources();

  source.emit('open');
  await settle();

  expect(server.pulls).toBe(2);

  // Usually the echo of this client's own push.
  source.emit('data', JSON.stringify({ revision: 5 }));
  source.emit('heartbeat');
  await settle();

  expect(server.pulls).toBe(2);

  source.emit('data', JSON.stringify({ revision: 6 }));
  await settle();

  expect(server.pulls).toBe(3);

  source.emit('data', 'not json');
  await settle();

  expect(server.pulls).toBe(4);

  // The browser reconnects by itself. Syncing shows if the server is gone.
  source.emit('error');
  await settle();

  expect(server.pulls).toBe(5);
  expect(sources()).toHaveLength(1);
});

test('a closed stream is reopened with backoff', async () => {
  const { client } = setup({ events: true });
  client.connect('home');
  const fail = () => {
    const source = sources().at(-1)!;
    source.readyState = FakeEventSource.CLOSED;
    source.emit('error');
  };

  for (const delay of [5_000, 10_000, 15_000, 15_000]) {
    const count = sources().length;
    fail();
    await vi.advanceTimersByTimeAsync(delay - 1);

    expect(sources()).toHaveLength(count);

    await vi.advanceTimersByTimeAsync(1);

    expect(sources()).toHaveLength(count + 1);
  }

  // A successful connection resets the backoff.
  sources().at(-1)!.emit('open');
  fail();
  await vi.advanceTimersByTimeAsync(5_000);

  expect(sources()).toHaveLength(6);
});

test('a stream that has gone silent is replaced', async () => {
  const { client } = setup({ events: true });
  const disconnect = client.connect('home');
  const [source] = sources();
  source.emit('open');

  // Heartbeats keep it open.
  for (let index = 0; index < 6; index++) {
    await vi.advanceTimersByTimeAsync(10_000);
    source.emit('heartbeat');
  }

  expect(sources()).toHaveLength(1);

  await vi.advanceTimersByTimeAsync(40_001);

  expect(source.readyState).toBe(FakeEventSource.CLOSED);
  expect(sources()).toHaveLength(2);

  // Disconnecting stops a pending reconnect.
  const replacement = sources()[1];
  replacement.readyState = FakeEventSource.CLOSED;
  replacement.emit('error');
  disconnect();
  await vi.advanceTimersByTimeAsync(60_000);

  expect(sources()).toHaveLength(2);
});

test('stale events on closed or replaced streams are ignored', async () => {
  const { server, client } = setup({ events: true });
  const disconnect = client.connect('home');
  await settle();

  expect(server.pulls).toBe(1);

  const [first] = sources();

  // Trigger a replacement via silence watchdog.
  await vi.advanceTimersByTimeAsync(40_001);
  await settle();

  expect(sources()).toHaveLength(2);

  const pullsBefore = server.pulls;

  // Late events on the replaced source do nothing and don't close the new one.
  first.emit('open');
  first.emit('heartbeat');
  first.emit('data', JSON.stringify({ revision: 99 }));
  first.emit('error');
  await settle();

  expect(server.pulls).toBe(pullsBefore);
  expect(sources()).toHaveLength(2);

  // Late error after disconnect does not schedule a zombie reconnect.
  const second = sources()[1];
  disconnect();
  second.readyState = FakeEventSource.CLOSED;
  second.emit('error');
  await vi.advanceTimersByTimeAsync(60_000);

  expect(sources()).toHaveLength(2);
});

test('coming back online or visible revives a closed stream and syncs', async () => {
  const { browser, server, client } = setup({ events: true });
  const fakeDoc = Object.assign(new EventTarget(), {
    visibilityState: 'hidden',
  });
  vi.stubGlobal('document', fakeDoc);

  // Subscribed but unconnected space updates on offline/online too.
  const subListener = vi.fn();
  client.subscribe('unconnected', subListener);
  browser.setOnline(false);

  expect(subListener).toHaveBeenCalledTimes(1);

  browser.setOnline(true);

  expect(subListener).toHaveBeenCalledTimes(2);

  const disconnect = client.connect('home');
  await settle();

  expect(server.pulls).toBe(1);

  // Stream closes and waits on backoff; coming online revives it at once.
  const first = sources()[0];
  first.readyState = FakeEventSource.CLOSED;
  first.emit('error');
  browser.setOnline(false);
  browser.setOnline(true);
  await settle();

  expect(sources()).toHaveLength(2);

  // Hidden tab event does nothing; becoming visible syncs and revives a closed stream.
  const second = sources()[1];
  second.readyState = FakeEventSource.CLOSED;
  second.emit('error');
  await settle();
  const pullsBefore = server.pulls;
  fakeDoc.dispatchEvent(new Event('visibilitychange'));
  await settle();

  expect(server.pulls).toBe(pullsBefore);
  expect(sources()).toHaveLength(2);

  fakeDoc.visibilityState = 'visible';
  fakeDoc.dispatchEvent(new Event('visibilitychange'));
  await settle();

  expect(server.pulls).toBe(pullsBefore + 1);
  expect(sources()).toHaveLength(3);

  // Visible while offline does nothing.
  browser.setOnline(false);
  fakeDoc.dispatchEvent(new Event('visibilitychange'));
  await settle();

  expect(sources()).toHaveLength(3);

  // Coming online replaces the pre-offline socket even if it hadn't closed yet.
  browser.setOnline(true);
  await settle();

  expect(sources()).toHaveLength(4);

  sources()[3].emit('open');
  await settle();

  // Visible while stream is still open & fresh does not replace it.
  fakeDoc.dispatchEvent(new Event('visibilitychange'));
  await settle();

  expect(sources()).toHaveLength(4);

  // Returning to a tab fires visibilitychange then focus; only one sync runs.
  const beforeSwitch = server.pulls;
  fakeDoc.dispatchEvent(new Event('visibilitychange'));
  browser.window.dispatchEvent(new Event('focus'));
  await settle();

  expect(server.pulls).toBe(beforeSwitch + 1);

  disconnect();

  // Connecting while offline does not open an EventSource until back online.
  browser.setOnline(false);
  const disconnectOffline = client.connect('offline-space');
  await settle();

  expect(sources()).toHaveLength(4);

  browser.setOnline(true);
  await settle();

  expect(sources()).toHaveLength(5);

  disconnectOffline();
});

test('an SSE echo during an in-flight sync does not cause a redundant pull', async () => {
  const browser = stubBrowser({ locks: false });
  void browser;
  let serverCursor = 5;
  let pulls = 0;
  let releasePull: (() => void) | undefined;
  const client = createSyncClient<TestEntities>({
    name: 'echo',
    url: '/sync',
    events: true,
    onError: () => {},
    fetch: async () => {
      pulls += 1;
      const cursor = serverCursor;
      if (pulls === 1 || pulls === 2) {
        await new Promise<void>((resolve) => {
          releasePull = resolve;
        });
      }
      return Response.json({
        changes: [],
        cursor,
        epoch: 0,
        hasMore: false,
      });
    },
  });

  const disconnect = client.connect('home');
  await vi.advanceTimersByTimeAsync(0);

  expect(pulls).toBe(1);

  const [source] = sources();

  // Echo of revision 5 arrives while pull #1 (which returns cursor 5) is in flight.
  source.emit('data', JSON.stringify({ revision: 5 }));
  releasePull!();
  await settle();

  expect(pulls).toBe(1);

  // A newer revision 6 arrives while pull #2 (which returns cursor 5) is in flight.
  const syncing = client.sync('home');
  await vi.advanceTimersByTimeAsync(0);

  expect(pulls).toBe(2);

  serverCursor = 6;
  source.emit('data', JSON.stringify({ revision: 6 }));
  releasePull!();
  await syncing;
  await settle();

  expect(pulls).toBe(3);

  disconnect();
});

test('connect works without window or EventSource', async () => {
  const { server, client } = setup({ events: true });
  vi.stubGlobal('window', undefined);
  vi.stubGlobal('EventSource', undefined);
  const disconnect = client.connect('home');
  await settle();

  expect(server.pulls).toBe(1);
  expect(sources()).toEqual([]);

  disconnect();
});

test('a client outside a browser can be closed', async () => {
  vi.stubGlobal('window', undefined);
  const client = createSyncClient<TestEntities>({ name: 'node', url: '/sync' });

  await expect(client.close()).resolves.toBeUndefined();
});

test('a store whose subscribe returns something else than a function', async () => {
  stubBrowser();
  // Allowed, as subscribe returned void before.
  const subscribe: (listener: () => void) => void = () => 1;
  const client = createSyncClient<TestEntities>({
    name: 'old',
    url: '/sync',
    store: { get() {}, set() {}, delete() {}, keys: () => [], subscribe },
  });

  await expect(client.close()).resolves.toBeUndefined();
});
