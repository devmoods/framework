import { FakeEventSource, stubBrowser, type TestEntities } from './browser.js';

import { createSyncClient } from '../client.js';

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
  const server = { cursor: 5, pulls: 0, fail: false, failStatus: 503 };
  const client = createSyncClient<TestEntities>({
    name: 'connection',
    url: '/sync',
    events,
    onError: () => {},
    fetch: async (_input, init) => {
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
