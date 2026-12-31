import { Forbidden, sql } from '@devmoods/express-extras';

import { createTestClient, stubBrowser, type TestEntities } from './browser.js';
import { createTestEngine, id, postgres, serve } from './utils.js';

import {
  createSyncClient,
  type ImportedSpace,
  localStorageStore,
  type Operation,
  type Row,
  SyncHttpError,
} from '../client.js';

let server: Awaited<ReturnType<typeof serve>>;
let paged: Awaited<ReturnType<typeof serve>>;
const engine = createTestEngine();

beforeAll(async () => {
  server = await serve(engine);
  paged = await serve(createTestEngine({ pageSize: 2 }));
});

afterAll(async () => {
  await server.close();
  await paged.close();
  await postgres.end();
});

beforeEach(() => {
  // Edits schedule a sync. Tests sync explicitly instead.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});

afterEach(() => {
  vi.useRealTimers();
});

const device = (name: string, user = name) =>
  createTestClient({ name, user, url: server.url });

/** Holds a client's requests until they are released. */
function hold(client: ReturnType<typeof device>) {
  let release!: (response?: Response) => void;
  const answer = new Promise<Response | undefined>((resolve) => {
    release = resolve;
  });
  client.test.intercept = () => answer;
  return release;
}

const sent = (client: ReturnType<typeof device>, count: number) =>
  vi.waitFor(() => expect(client.requests).toHaveLength(count));

test('edits show at once and reach other devices', async () => {
  stubBrowser();
  const alice = device('alice');
  const bob = device('bob');
  const space = id();

  const project = await alice.insert(space, 'projects', { name: 'Home' });

  expect(project).toEqual({ id: expect.any(String), name: 'Home' });

  const rows = alice.rows(space, 'projects');

  expect(rows).toEqual([project]);
  expect(alice.rows(space, 'projects')).toBe(rows);
  expect(alice.rows(space, 'tasks')).toEqual([]);
  expect(alice.get(space, 'projects', project.id)).toEqual(project);
  expect(alice.status(space)).toEqual({
    status: 'pending',
    pending: 1,
    pulled: false,
    loaded: true,
  });

  await alice.sync(space);

  expect(alice.status(space)).toEqual({
    status: 'synced',
    pending: 0,
    pulled: true,
    loaded: true,
  });
  expect(alice.status(space)).toBe(alice.status(space));
  expect(alice.requests.map((request) => request.method)).toEqual([
    'POST',
    'GET',
  ]);
  expect(alice.requests[0].body).toEqual([
    {
      operationId: expect.any(String),
      entity: 'projects',
      id: project.id,
      op: 'insert',
      data: { name: 'Home' },
    },
  ]);

  await bob.sync(space);

  expect(bob.rows(space, 'projects')).toEqual([project]);
  expect(alice.errors).toEqual([]);
});

test('concurrent edits of different fields are both kept', async () => {
  stubBrowser();
  const alice = device('alice');
  const bob = device('bob');
  const space = id();
  const task = await alice.insert(space, 'tasks', {
    projectId: null,
    title: 'Milk',
    done: false,
    dueAt: null,
  });
  await alice.sync(space);
  await bob.sync(space);

  await alice.update(space, 'tasks', task.id, { done: true });
  await bob.update(space, 'tasks', task.id, { title: 'Oat milk' });
  await alice.sync(space);
  await bob.sync(space);
  await alice.sync(space);

  const expected = { ...task, title: 'Oat milk', done: true };

  expect(alice.rows(space, 'tasks')).toEqual([expected]);
  expect(bob.rows(space, 'tasks')).toEqual([expected]);
});

test('consecutive edits of a row are sent as one operation', async () => {
  stubBrowser();
  const alice = device('alice');
  const space = id();

  const project = await alice.insert(space, 'projects', { name: 'Home' });
  await alice.update(space, 'projects', project.id, { name: 'Cabin' });
  await alice.sync(space);

  expect(alice.requests[0].body).toEqual([
    expect.objectContaining({ op: 'insert', data: { name: 'Cabin' } }),
  ]);

  // Only the last operation can be merged: later ones may depend on it.
  const other = await alice.insert(space, 'projects', { name: 'Garage' });
  await alice.update(space, 'projects', project.id, { name: 'Lake' });
  await alice.update(space, 'projects', other.id, { name: 'Shed' });
  await alice.update(space, 'projects', other.id, { name: 'Barn' });
  // A delete replaces the edits before it.
  const temporary = await alice.insert(space, 'projects', { name: 'Temp' });
  await alice.delete(space, 'projects', temporary.id);

  // Edits after a delete are ignored.
  expect(
    await alice.update(space, 'projects', temporary.id, { name: 'Gone' }),
  ).toBeUndefined();

  await alice.sync(space);

  expect(
    alice.requests[2].body.map(
      ({ op, data }: { op: string; data: object }) => ({
        op,
        data,
      }),
    ),
  ).toEqual([
    { op: 'insert', data: { name: 'Garage' } },
    { op: 'update', data: { name: 'Lake' } },
    { op: 'update', data: { name: 'Barn' } },
    { op: 'delete', data: undefined },
  ]);
  expect(
    alice
      .rows(space, 'projects')
      .map((row) => row.name)
      .sort(),
  ).toEqual(['Barn', 'Lake']);
});

test('an edit is not merged into a push that can still arrive', async () => {
  stubBrowser();
  const alice = device('alice');
  const space = id();
  const project = await alice.insert(space, 'projects', { name: 'Home' });
  await alice.sync(space);

  await alice.update(space, 'projects', project.id, { name: 'Cabin' });
  const release = hold(alice);
  const syncing = alice.sync(space);
  await sent(alice, 3);
  const late = alice.requests[2].body;

  expect(late).toEqual([
    {
      operationId: expect.any(String),
      entity: 'projects',
      id: project.id,
      op: 'update',
      data: { name: 'Cabin' },
    },
  ]);

  await alice.update(space, 'projects', project.id, { name: 'Lake' });

  expect(alice.status(space).pending).toBe(2);

  // The push times out, and reaches the server after the next one.
  release(new Response(null, { status: 504 }));
  await syncing;
  alice.test.intercept = undefined;
  await alice.sync(space);

  expect(alice.requests[3].body).toEqual([
    late[0],
    expect.objectContaining({ op: 'update', data: { name: 'Lake' } }),
  ]);

  await engine.apply(space, late, { userId: 'alice' });
  await alice.sync(space);

  expect(alice.rows(space, 'projects')).toEqual([{ ...project, name: 'Lake' }]);
  expect(alice.status(space).pending).toBe(0);
});

test('a long outbox is pushed in batches', async () => {
  stubBrowser();
  const alice = device('alice');
  const space = id();
  await alice.mutate(space, (transaction) => {
    for (let index = 0; index < 55; index++) {
      transaction.insert('projects', { name: `Project ${index}` });
    }
  });
  await alice.sync(space);

  expect(
    alice.requests
      .filter((request) => request.method === 'POST')
      .map((request) => request.body.length),
  ).toEqual([50, 5]);
  expect(alice.rows(space, 'projects')).toHaveLength(55);
  expect(alice.status(space).pending).toBe(0);
});

test.each([
  {
    kind: 'ASCII',
    names: ['A', 'B', 'C'].map((letter) => letter.repeat(30_000)),
    batches: [2, 1],
  },
  {
    kind: 'mixed',
    names: [
      'A'.repeat(10_000),
      '雪'.repeat(12_000),
      '😀'.repeat(4_600),
      'B'.repeat(800),
    ],
    batches: [3, 1],
  },
])('a push counts UTF-8 bytes for $kind text', async ({ names, batches }) => {
  stubBrowser();
  const alice = device('alice');
  const space = id();

  for (const name of names) {
    await alice.insert(space, 'projects', { name });
  }
  await alice.sync(space);

  expect(
    alice.requests
      .filter((request) => request.method === 'POST')
      .map((request) => request.body.length),
  ).toEqual(batches);
  // The server refuses names that long.
  expect(alice.rejections).toHaveLength(names.length);
});

test('edits in a transaction are written together', async () => {
  stubBrowser();
  const alice = device('alice');
  const space = id();

  const result = await alice.mutate(space, (transaction) => {
    const project = transaction.insert('projects', { id: id(), name: 'Home' });
    transaction.insert('tasks', {
      projectId: project.id,
      title: 'Paint',
      done: false,
      dueAt: null,
    });

    expect(transaction.get('projects', project.id)).toEqual(project);

    return transaction.rows('tasks').length;
  });

  expect(result).toBe(1);
  // Reads alone don't schedule a sync.
  expect(
    await alice.mutate(space, (transaction) =>
      transaction.rows('nope' as 'tasks'),
    ),
  ).toEqual([]);

  await alice.sync(space);

  expect(alice.requests[0].body).toHaveLength(2);
});

test('deletes win over edits made without them, and take children along', async () => {
  stubBrowser();
  const alice = device('alice');
  const bob = device('bob');
  const space = id();
  const project = await alice.insert(space, 'projects', { name: 'Home' });
  const task = await alice.insert(space, 'tasks', {
    projectId: project.id,
    title: 'Paint',
    done: false,
    dueAt: null,
  });
  await alice.sync(space);
  await bob.sync(space);

  await bob.delete(space, 'projects', project.id);
  await bob.sync(space);
  await alice.update(space, 'tasks', task.id, { done: true });
  await alice.sync(space);

  expect(alice.rows(space, 'projects')).toEqual([]);
  expect(alice.rows(space, 'tasks')).toEqual([]);
  expect(alice.rejections).toEqual([]);
});

test('refused edits are dropped and reported, and the rest sync', async () => {
  stubBrowser();
  const alice = device('alice');
  const space = id();

  await alice.insert(space, 'projects', { name: 'x'.repeat(51) });
  const project = await alice.insert(space, 'projects', { name: 'Home' });
  await alice.sync(space);

  expect(alice.rejections).toEqual(['name must be at most 50 characters']);
  expect(alice.rows(space, 'projects')).toEqual([project]);
  expect(alice.status(space)).toMatchObject({ status: 'synced', pending: 0 });
});

test('a failed sync keeps the edits and shows an error until a sync succeeds', async () => {
  stubBrowser();
  const alice = device('alice');
  const space = id();
  await alice.insert(space, 'projects', { name: 'Home' });

  alice.test.intercept = () => new Response(null, { status: 502 });
  await alice.sync(space);

  expect(alice.errors).toEqual([new SyncHttpError(502)]);
  expect((alice.errors[0] as SyncHttpError).status).toBe(502);
  expect(alice.status(space)).toMatchObject({ status: 'error', pending: 1 });

  alice.test.intercept = undefined;
  await alice.sync(space);

  expect(alice.status(space)).toMatchObject({ status: 'synced', pending: 0 });
});

test('a page that does not move the cursor is an error', async () => {
  stubBrowser();
  const alice = device('alice');
  alice.test.intercept = () =>
    Response.json({ changes: [], cursor: 0, epoch: 0, hasMore: true });
  await alice.sync(id());

  expect(alice.errors).toEqual([new Error('Sync page did not advance')]);
});

test('pulls page through the changes', async () => {
  stubBrowser();
  const alice = createTestClient({ name: 'alice', url: paged.url });
  const bob = createTestClient({ name: 'bob', user: 'bob', url: paged.url });
  const space = id();

  for (const name of ['A', 'B', 'C', 'D', 'E']) {
    await alice.insert(space, 'projects', { name });
  }
  await alice.sync(space);

  await bob.sync(space);

  expect(
    bob
      .rows(space, 'projects')
      .map((row) => row.name)
      .sort(),
  ).toEqual(['A', 'B', 'C', 'D', 'E']);
  expect(bob.requests.map((request) => request.url.search)).toEqual([
    '?since=0',
    '?since=2&epoch=0',
    '?since=4&epoch=0',
  ]);
});

test('offline, edits wait and the status says so', async () => {
  const browser = stubBrowser();
  const alice = device('alice');
  const space = id();
  browser.setOnline(false);

  await alice.insert(space, 'projects', { name: 'Home' });

  expect(alice.status(space)).toEqual({
    status: 'offline',
    pending: 1,
    pulled: false,
    loaded: true,
  });

  await vi.advanceTimersByTimeAsync(1_000);

  expect(alice.requests).toEqual([]);

  // Back online, the edit is sent, also when the space isn't connected.
  browser.setOnline(true);
  await alice.sync(space);

  expect(alice.requests[0].body).toHaveLength(1);
  expect(alice.status(space)).toMatchObject({ status: 'synced', pending: 0 });

  await alice.insert(space, 'projects', { name: 'Cabin' });
  await alice.insert(space, 'projects', { name: 'Boat' });
  // The scheduled sync runs after a short pause, once for both edits.
  await vi.advanceTimersByTimeAsync(400);
  await alice.sync(space);

  expect(
    alice.requests.filter((request) => request.method === 'POST').at(-1)!.body,
  ).toHaveLength(2);
});

test('edits to spaces that are not open are sent when another space is connected', async () => {
  stubBrowser();
  const alice = device('alice');
  const [waiting, synced, open] = [id(), id(), id()];
  await alice.insert(waiting, 'projects', { name: 'Home' });
  await alice.insert(synced, 'projects', { name: 'Cabin' });
  await alice.sync(synced);
  localStorage.setItem('other', 'x');
  alice.requests.length = 0;

  const disconnect = alice.connect(open);
  await alice.sync(waiting);
  await alice.sync(open);
  disconnect();

  expect(alice.status(waiting)).toMatchObject({ status: 'synced', pending: 0 });
  expect(
    alice.requests.filter((request) => request.url.pathname.endsWith(synced)),
  ).toEqual([]);

  // Apps can also ask for it, e.g. at startup.
  await alice.insert(waiting, 'projects', { name: 'Boat' });
  await alice.syncPending();

  expect(alice.status(waiting).pending).toBe(0);
});

test('a failed push to a space that is not open is tried again, unless the server refused it', async () => {
  stubBrowser();
  const alice = device('alice');
  const space = id();
  await alice.insert(space, 'projects', { name: 'Home' });

  alice.test.intercept = () => new Response(null, { status: 503 });
  await alice.sync(space);
  alice.test.intercept = undefined;
  await vi.advanceTimersByTimeAsync(30_000);
  await alice.sync(space);

  expect(alice.status(space)).toMatchObject({ status: 'synced', pending: 0 });

  // Without edits to send, there is nothing to try again for.
  alice.test.intercept = () => new Response(null, { status: 503 });
  await alice.sync(space);

  const retried = async (status: number) => {
    alice.test.intercept = () => new Response(null, { status });
    await alice.insert(space, 'projects', { name: `After ${status}` });
    await vi.advanceTimersByTimeAsync(400);
    await alice.sync(space);
    alice.requests.length = 0;
    await vi.advanceTimersByTimeAsync(30_000);
    for (let index = 0; index < 5; index++) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    const count = alice.requests.length;
    await alice.sync(space);
    return count > 0;
  };

  expect(await retried(408)).toBe(true);
  expect(await retried(429)).toBe(true);
  expect(await retried(503)).toBe(true);
  // The server said no. Asking again by itself would not help.
  expect(await retried(403)).toBe(false);
});

test('a user who may only read gets the changes of others, also with an edit that is refused', async () => {
  stubBrowser();
  const access = { read: true, write: false };
  const guarded = await serve(
    createTestEngine({
      authorize({ access: wanted, req }) {
        const userId = req.get('x-user')!;
        if (userId === 'viewer' && !access[wanted]) {
          throw Forbidden();
        }
        return { userId };
      },
    }),
  );

  try {
    const alice = createTestClient({ name: 'alice', url: guarded.url });
    const viewer = createTestClient({
      name: 'viewer',
      user: 'viewer',
      url: guarded.url,
    });
    const space = id();
    const home = await alice.insert(space, 'projects', { name: 'Home' });
    await alice.sync(space);

    const mine = await viewer.insert(space, 'projects', { name: 'Mine' });
    await viewer.sync(space);

    expect(viewer.requests.map((request) => request.method)).toEqual([
      'POST',
      'GET',
    ]);
    expect(viewer.rows(space, 'projects')).toEqual([home, mine]);
    // The edit is not saved, so it is still an error. It is kept.
    expect(viewer.errors).toEqual([new SyncHttpError(403)]);
    expect(viewer.rejections).toEqual([]);
    expect(viewer.status(space)).toEqual({
      status: 'error',
      pending: 1,
      pulled: true,
      loaded: true,
    });

    // Without read access there is nothing to pull. It is one error a sync.
    access.read = false;
    await viewer.sync(space);

    expect(viewer.errors).toHaveLength(2);
    expect(viewer.errors[1]).toEqual(new SyncHttpError(403));

    // Access to write sends the edit.
    access.read = true;
    access.write = true;
    await viewer.sync(space);
    await alice.sync(space);

    expect(viewer.errors).toHaveLength(2);
    expect(viewer.status(space)).toMatchObject({
      status: 'synced',
      pending: 0,
    });
    expect(alice.rows(space, 'projects')).toEqual([home, mine]);
  } finally {
    await guarded.close();
  }
});

test('a push that is refused and then taken in the same sync is not an error', async () => {
  stubBrowser();
  const alice = device('alice');
  const space = id();
  await alice.insert(space, 'projects', { name: 'Home' });
  let pushes = 0;
  alice.test.intercept = (request) => {
    if (request.method !== 'POST') {
      return undefined;
    }
    pushes += 1;
    if (pushes > 1) {
      return undefined;
    }
    // Asks for another round.
    void alice.sync(space);
    return new Response(null, { status: 403 });
  };
  await alice.sync(space);

  expect(pushes).toBe(2);
  expect(alice.errors).toEqual([]);
  expect(alice.status(space)).toMatchObject({ status: 'synced', pending: 0 });
});

test('a push the server cannot take is sent in smaller parts', async () => {
  stubBrowser();
  const alice = device('alice');
  const space = id();
  await alice.mutate(space, (transaction) => {
    for (let index = 0; index < 7; index++) {
      transaction.insert('projects', { name: `Project ${index}` });
    }
  });
  // A server with a lower batch size, or a smaller body limit.
  alice.test.intercept = (request) =>
    request.method === 'POST' && request.body.length > 2
      ? new Response(null, { status: request.body.length > 4 ? 400 : 413 })
      : undefined;
  await alice.sync(space);

  expect(
    alice.requests
      .filter((request) => request.method === 'POST')
      .map((request) => request.body.length),
  ).toEqual([7, 4, 2, 2, 2, 1]);
  expect(alice.errors).toEqual([]);
  expect(alice.status(space)).toMatchObject({ status: 'synced', pending: 0 });
});

test('an edit too large for the server is dropped and reported, and the rest sync', async () => {
  stubBrowser();
  const alice = device('alice');
  const space = id();
  await alice.insert(space, 'projects', { name: 'Huge' });
  const project = await alice.insert(space, 'projects', { name: 'Home' });
  alice.test.intercept = (request) =>
    request.method === 'POST' &&
    request.body.some(
      (operation: Operation) =>
        operation.op === 'insert' && operation.data.name === 'Huge',
    )
      ? new Response(null, { status: 413 })
      : undefined;
  await alice.sync(space);

  expect(alice.rejections).toEqual(['The operation is too large']);
  expect(alice.rows(space, 'projects')).toEqual([project]);
  expect(alice.status(space)).toMatchObject({ status: 'synced', pending: 0 });

  // Other refusals of a whole push keep the edits: they may be temporary.
  await alice.insert(space, 'projects', { name: 'Cabin' });
  alice.test.intercept = () => new Response(null, { status: 400 });
  await alice.sync(space);

  expect(alice.errors).toEqual([new SyncHttpError(400)]);
  expect(alice.status(space)).toMatchObject({ status: 'error', pending: 1 });

  alice.test.intercept = () => {
    throw new TypeError('Failed to fetch');
  };
  await alice.sync(space);

  expect(alice.errors[1]).toEqual(new TypeError('Failed to fetch'));
  expect(alice.status(space).pending).toBe(1);
});

test('IDs are made without crypto.randomUUID, which needs a secure context', async () => {
  stubBrowser();
  const { webcrypto } = await import('node:crypto');
  vi.stubGlobal('crypto', {
    getRandomValues: webcrypto.getRandomValues.bind(webcrypto),
  });
  const alice = device('alice');
  const project = await alice.insert('local', 'projects', { name: 'Home' });

  expect(project.id).toMatch(
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  );
});

test('syncs requested together share a run, and requests during a run run again', async () => {
  stubBrowser();
  const alice = device('alice');
  const space = id();

  const release = hold(alice);
  const first = alice.sync(space);
  await sent(alice, 1);

  expect(alice.sync(space)).toBe(first);
  expect(alice.status(space).status).toBe('syncing');

  release();
  await first;

  expect(alice.requests.map((request) => request.method)).toEqual([
    'GET',
    'GET',
  ]);
});

test('a sync requested as a run finishes runs again', async () => {
  const browser = stubBrowser();
  const alice = device('alice');
  const space = id();
  let requested = false;
  browser.navigator.locks = {
    request: async (name: string, task: () => Promise<unknown>) => {
      const result = await task();
      if (name.includes('sync-run') && !requested) {
        requested = true;
        void alice.sync(space);
      }
      return result;
    },
  } as unknown as LockManager;

  await alice.sync(space);
  await vi.waitFor(() => expect(alice.requests).toHaveLength(2));
});

test('when the server says so, the copy is pulled again and unconfirmed edits are resent', async () => {
  stubBrowser();
  const alice = device('alice');
  const bob = device('bob');
  const space = id();
  await alice.insert(space, 'projects', { name: 'Home' });
  await alice.sync(space);
  await bob.sync(space);
  await postgres.query(
    sql`update sync_engine_spaces set epoch = 1 where space_id = ${space}`,
  );

  const cabin = await alice.insert(space, 'projects', { name: 'Cabin' });
  alice.requests.length = 0;
  await alice.sync(space);

  expect(
    alice.requests.map((request) => `${request.method} ${request.url.search}`),
  ).toEqual([
    'POST ',
    'GET ?since=1&epoch=0',
    // The reset cleared the confirmation, so the edit is sent again.
    'POST ',
    'GET ?since=2&epoch=1',
  ]);
  expect(alice.rows(space, 'projects')).toHaveLength(2);
  expect(alice.status(space)).toMatchObject({ pending: 0, pulled: true });

  await bob.sync(space);

  expect(bob.rows(space, 'projects')).toContainEqual(cabin);
});

test('a pull that races with another tab continues from where that tab got to', async () => {
  stubBrowser({ locks: false });
  const tab = device('alice');
  const other = device('alice');
  const space = id();
  await tab.insert(space, 'projects', { name: 'Home' });
  await tab.sync(space);
  await other.insert(space, 'projects', { name: 'Cabin' });

  let raced = false;
  tab.test.intercept = async (request) => {
    if (request.method === 'GET' && !raced) {
      raced = true;
      await other.sync(space);
    }
    return undefined;
  };
  await tab.sync(space);

  // The other tab got to revision 2 while this tab's pull was in flight.
  expect(tab.requests.slice(-2).map((request) => request.url.search)).toEqual([
    '?since=1&epoch=0',
    '?since=2&epoch=0',
  ]);
  expect(tab.rows(space, 'projects')).toHaveLength(2);
});

test('a new version drops the local copy but keeps unsent edits', async () => {
  const browser = stubBrowser();
  const alice = device('alice');
  const space = id();
  await alice.insert(space, 'projects', { name: 'Home' });
  await alice.sync(space);
  const cabin = await alice.insert(space, 'projects', { name: 'Cabin' });

  const upgraded = createTestClient({
    name: 'alice',
    url: server.url,
    version: 2,
  });

  expect(upgraded.rows(space, 'projects')).toEqual([cabin]);
  expect(upgraded.status(space)).toMatchObject({ pending: 1, pulled: false });

  await upgraded.sync(space);

  expect(upgraded.rows(space, 'projects')).toHaveLength(2);

  // A broken copy starts over, keeping what looks like edits.
  const key = `alice:sync:${space}`;
  browser.storage.setItem(key, '{');

  expect(device('alice').rows(space, 'projects')).toEqual([]);

  browser.storage.setItem(
    key,
    JSON.stringify({
      outbox: [
        {
          operationId: 'a',
          entity: 'projects',
          id: 'x',
          op: 'insert',
          data: { name: 'Kept' },
          revision: 3,
        },
        { operationId: 'b', entity: 'projects', id: 'y', op: 'move' },
        null,
        // An update shows only once its row is there.
        {
          operationId: 'c',
          entity: 'projects',
          id: 'z',
          op: 'update',
          data: { name: 'Later' },
        },
      ],
    }),
  );
  const restored = device('alice');

  expect(restored.rows(space, 'projects')).toEqual([{ id: 'x', name: 'Kept' }]);
  expect(restored.status(space).pending).toBe(2);

  browser.storage.setItem(key, 'null');

  expect(device('alice').rows(space, 'projects')).toEqual([]);

  browser.storage.setItem(
    key,
    JSON.stringify({ version: 1, cursor: 0, rows: null, outbox: [] }),
  );

  expect(device('alice').rows(space, 'projects')).toEqual([]);
});

test('data from an older version of the app is brought in, unsent edits included', async () => {
  const browser = stubBrowser();
  const alice = device('alice');
  const space = id();
  const home = await alice.insert(space, 'projects', { name: 'Home' });
  await alice.sync(space);
  // Already applied by the server, but the old version never heard back.
  const applied = alice.requests[0].body[0];

  const cabin = { id: id(), name: 'Cabin' };
  const legacy = new Map<string, ImportedSpace>([
    [
      space,
      {
        cursor: 1,
        pulled: true,
        rows: { projects: [home] },
        outbox: [
          applied,
          {
            operationId: id(),
            entity: 'projects',
            id: cabin.id,
            op: 'insert',
            data: { name: 'Cabin' },
          },
          { op: 'garbage' } as unknown as Operation,
        ],
      },
    ],
  ]);
  const migrate = {
    read: (spaceId: string) => legacy.get(spaceId),
    remove: vi.fn((spaceId: string) => legacy.delete(spaceId)),
  };
  const upgraded = createTestClient({ name: 'new', url: server.url, migrate });

  // Usable at once, offline too.
  expect(upgraded.rows(space, 'projects')).toEqual([home, cabin]);
  expect(upgraded.status(space)).toMatchObject({ pending: 2, pulled: true });

  await vi.waitFor(() => expect(migrate.remove).toHaveBeenCalledWith(space));

  expect(browser.storage.getItem(`new:sync:${space}`)).not.toBeNull();

  await upgraded.sync(space);

  expect(upgraded.requests.map((request) => request.url.search)).toEqual([
    '',
    '?since=1',
  ]);
  // The edit the server already had is not applied again.
  expect((await engine.pull(space, 1)).cursor).toBe(2);
  expect(upgraded.rows(space, 'projects')).toEqual([home, cabin]);

  // An old tab still open on the device keeps writing the old format, while
  // this one has an unsent edit of its own.
  await upgraded.insert(space, 'projects', { name: 'Barn' });
  const [barn] = JSON.parse(
    browser.storage.getItem(`new:sync:${space}`)!,
  ).outbox;
  const shed = {
    operationId: id(),
    entity: 'projects',
    id: id(),
    op: 'insert' as const,
    data: { name: 'Shed' },
  };
  legacy.set(space, {
    cursor: 99,
    rows: { projects: [] },
    outbox: [barn, shed],
  });
  await upgraded.sync(space);

  expect(
    upgraded.requests.at(-2)!.body.map((operation: Operation) => operation.id),
  ).toEqual([barn.id, shed.id]);
  expect(upgraded.rows(space, 'projects').map((row) => row.name)).toEqual([
    'Home',
    'Cabin',
    'Barn',
    'Shed',
  ]);
  expect(legacy.has(space)).toBe(false);
});

test('imported rows without a cursor are replaced by the first pull', async () => {
  stubBrowser();
  const alice = device('alice');
  const space = id();
  const home = await alice.insert(space, 'projects', { name: 'Home' });
  await alice.sync(space);

  const legacy = new Map<string, ImportedSpace>([
    [
      space,
      {
        rows: { projects: [{ id: 'stale', name: 'Deleted long ago' } as Row] },
      },
    ],
  ]);
  const upgraded = createTestClient({
    name: 'new',
    url: server.url,
    migrate: {
      read: (spaceId) => legacy.get(spaceId),
      remove: (spaceId) => legacy.delete(spaceId),
    },
  });

  expect(upgraded.rows(space, 'projects')).toEqual([
    { id: 'stale', name: 'Deleted long ago' },
  ]);

  await upgraded.sync(space);

  expect(upgraded.rows(space, 'projects')).toEqual([home]);
});

test('a failure to save imported data is reported', async () => {
  const browser = stubBrowser();
  const space = id();
  const upgraded = createTestClient({
    name: 'new',
    url: server.url,
    migrate: { read: () => ({ outbox: [] }), remove: () => {} },
  });
  browser.storage.setItem = () => {
    throw new Error('Storage is full');
  };
  upgraded.rows(space, 'projects');
  await vi.waitFor(() =>
    expect(upgraded.errors).toEqual([new Error('Storage is full')]),
  );
});

test('writes from other tabs show up', async () => {
  const browser = stubBrowser();
  const tab = device('alice');
  const other = device('alice');
  const space = id();
  const listener = vi.fn();
  const unsubscribe = tab.subscribe(space, listener);

  expect(tab.rows(space, 'projects')).toEqual([]);

  const project = await other.insert(space, 'projects', { name: 'Home' });

  // Until the event arrives, the tab shows what it read before.
  expect(tab.rows(space, 'projects')).toEqual([]);

  browser.storageEvent(`alice:sync:${space}`);

  expect(tab.rows(space, 'projects')).toEqual([project]);
  expect(listener).toHaveBeenCalledTimes(1);

  browser.storageEvent('another-app');

  expect(listener).toHaveBeenCalledTimes(1);

  // Local storage was cleared in another tab.
  browser.storage.values.clear();
  browser.storageEvent(null);

  expect(tab.rows(space, 'projects')).toEqual([]);
  expect(listener).toHaveBeenCalledTimes(2);

  unsubscribe();
  browser.storageEvent(`alice:sync:${space}`);

  expect(listener).toHaveBeenCalledTimes(2);

  // Unsubscribing one of two listeners keeps the other subscribed.
  const a = vi.fn();
  const b = vi.fn();
  const stopA = tab.subscribe(space, a);
  const stopB = tab.subscribe(space, b);
  stopA();
  browser.storageEvent(`alice:sync:${space}`);

  expect(a).not.toHaveBeenCalled();
  expect(b).toHaveBeenCalledTimes(1);

  stopB();
});

test('without Web Locks, writes in a tab still take turns', async () => {
  stubBrowser({ locks: false });
  const alice = device('alice');
  const space = id();
  await Promise.all(
    ['A', 'B', 'C'].map((name) => alice.insert(space, 'projects', { name })),
  );

  expect(alice.rows(space, 'projects')).toHaveLength(3);
});

test('clear removes the local data of this app only', async () => {
  const browser = stubBrowser();
  const alice = device('alice');
  const space = id();
  browser.storage.setItem('other', 'kept');
  await alice.insert(space, 'projects', { name: 'Home' });
  const listener = vi.fn();
  alice.subscribe(space, listener);

  void alice.clear();

  expect(alice.rows(space, 'projects')).toEqual([]);
  expect([...browser.storage.values.keys()]).toEqual(['other']);
  expect(listener).toHaveBeenCalled();
});

test('a sync that is running when its space is cleared writes nothing', async () => {
  const browser = stubBrowser();
  const alice = device('alice');
  const space = id();
  await alice.insert(space, 'projects', { name: 'Home' });
  await alice.sync(space);
  void alice.clear();
  alice.requests.length = 0;

  // Before it has sent anything.
  let syncing = alice.sync(space);
  void alice.clear();
  await syncing;

  expect(browser.storage.values.size).toBe(0);
  expect(alice.requests).toEqual([]);

  // In a pull, with another round asked for.
  let release = hold(alice);
  syncing = alice.sync(space);
  await sent(alice, 1);
  void alice.sync(space);
  void alice.clear();
  release();
  await syncing;

  expect(alice.status(space).status).toBe('synced');

  await vi.advanceTimersByTimeAsync(60_000);

  expect(browser.storage.values.size).toBe(0);
  expect(alice.rows(space, 'projects')).toEqual([]);
  expect(alice.requests).toHaveLength(1);

  // In a push. The edit is refused, but it's gone already.
  await alice.insert(space, 'projects', { name: 'x'.repeat(51) });
  release = hold(alice);
  syncing = alice.sync(space);
  await sent(alice, 2);
  void alice.clear();
  release();
  await syncing;
  await vi.advanceTimersByTimeAsync(60_000);

  expect(browser.storage.values.size).toBe(0);
  expect(alice.requests).toHaveLength(2);
  expect(alice.rejections).toEqual([]);

  // In a push that fails.
  await alice.insert(space, 'projects', { name: 'Cabin' });
  release = hold(alice);
  syncing = alice.sync(space);
  await sent(alice, 3);
  void alice.clear();
  release(new Response(null, { status: 503 }));
  await syncing;
  await vi.advanceTimersByTimeAsync(60_000);

  expect(browser.storage.values.size).toBe(0);
  expect(alice.requests).toHaveLength(3);
  expect(alice.errors).toEqual([]);
});

test.each([true, false])(
  'a sync that starts after clear does not wait for the old one (Web Locks: %s)',
  async (locks) => {
    stubBrowser({ locks });
    const alice = device('alice');
    const space = id();
    await alice.insert(space, 'projects', { name: 'Home' });
    const release = hold(alice);
    const old = alice.sync(space);
    await sent(alice, 1);
    void alice.clear();

    // The next user.
    alice.test.intercept = undefined;
    const project = await alice.insert(space, 'projects', { name: 'Cabin' });
    await alice.sync(space);

    expect(alice.rows(space, 'projects')).toEqual([project]);
    expect(alice.status(space)).toEqual({
      status: 'synced',
      pending: 0,
      pulled: true,
      loaded: true,
    });

    // The old sync got an answer that makes it push again in smaller parts.
    const count = alice.requests.length;
    await alice.insert(space, 'projects', { name: 'Boat' });
    release(new Response(null, { status: 413 }));
    await old;
    await new Promise((resolve) => setImmediate(resolve));

    expect(alice.requests).toHaveLength(count);
    expect(alice.rejections).toEqual([]);
    expect(alice.status(space).pending).toBe(1);
  },
);

test('a sync does not send more after its space is cleared', async () => {
  stubBrowser();
  const alice = device('alice');
  const space = id();
  await alice.insert(space, 'projects', { name: 'A' });
  await alice.insert(space, 'projects', { name: 'B' });
  const release = hold(alice);
  const old = alice.sync(space);
  await sent(alice, 1);
  void alice.clear();
  await alice.insert(space, 'projects', { name: 'C' });
  // Too large: the old sync would send the outbox in smaller parts.
  release(new Response(null, { status: 413 }));
  await old;
  await new Promise((resolve) => setImmediate(resolve));

  expect(alice.requests).toHaveLength(1);
});

test('a sync that waits for another tab stops when its space is cleared', async () => {
  const browser = stubBrowser();
  const tab = device('alice');
  const other = device('alice');
  const space = id();
  const release = hold(other);
  const syncing = other.sync(space);
  await sent(other, 1);
  const waiting = tab.sync(space);
  await vi.waitFor(() => expect(tab.status(space).status).toBe('syncing'));
  void tab.clear();
  release();
  await Promise.all([syncing, waiting]);

  expect(tab.requests).toEqual([]);
  expect(browser.storage.values.size).toBe(0);
  expect([...tab.errors, ...other.errors]).toEqual([]);
});

test('a sync in another tab writes nothing after clear', async () => {
  const browser = stubBrowser();
  const tab = device('alice');
  const other = device('alice');
  const space = id();
  // The first pull: nothing of the space is stored yet.
  let release = hold(other);
  let syncing = other.sync(space);
  await sent(other, 1);
  void tab.clear();
  release();
  await syncing;

  expect(browser.storage.values.size).toBe(0);
  expect(other.errors).toEqual([]);
  expect(other.status(space).status).toBe('synced');

  // The next user has edits already when the answer comes.
  release = hold(other);
  syncing = other.sync(space);
  await sent(other, 2);
  void tab.clear();
  await tab.insert(space, 'projects', { name: 'Cabin' });
  release();
  await syncing;

  expect(tab.status(space)).toEqual({
    status: 'pending',
    pending: 1,
    pulled: false,
    loaded: true,
  });
});

test.each([(space: string) => `alice:sync:${space}`, () => null])(
  'a sync stops when another tab says the space is cleared',
  async (storageKey) => {
    const browser = stubBrowser();
    const tab = device('alice');
    const other = device('alice');
    const space = id();
    const release = hold(other);
    const syncing = other.sync(space);
    await sent(other, 1);

    // An edit in the other tab is no reason to stop.
    await tab.insert(space, 'projects', { name: 'Home' });
    browser.storageEvent(storageKey(space));

    expect(other.status(space).status).toBe('syncing');

    void tab.clear();
    browser.storageEvent(storageKey(space));

    expect(other.status(space).status).toBe('synced');

    // Syncs can start again at once, in both tabs.
    await syncing;
    await tab.sync(space);

    expect(tab.status(space).pulled).toBe(true);

    release();
  },
);

test('a sync goes on when another tab has a newer version', async () => {
  stubBrowser();
  const space = id();
  const alice = device('alice');
  const upgraded = createTestClient({
    name: 'alice',
    version: 2,
    url: server.url,
  });
  const release = hold(alice);
  const syncing = alice.sync(space);
  await sent(alice, 1);
  await upgraded.insert(space, 'projects', { name: 'Home' });
  release();
  await syncing;

  expect(alice.status(space).pulled).toBe(true);
});

test('clear can remove one space', async () => {
  const browser = stubBrowser();
  const alice = device('alice');
  const [left, kept] = [id(), id()];
  await alice.insert(left, 'projects', { name: 'Left' });
  const project = await alice.insert(kept, 'projects', { name: 'Kept' });
  const leftListener = vi.fn();
  const keptListener = vi.fn();
  alice.subscribe(left, leftListener);
  alice.subscribe(kept, keptListener);

  void alice.clear(left);

  expect(leftListener).toHaveBeenCalled();
  expect(keptListener).not.toHaveBeenCalled();
  expect(alice.rows(left, 'projects')).toEqual([]);
  expect(alice.rows(kept, 'projects')).toEqual([project]);
  expect([...browser.storage.values.keys()]).toEqual([`alice:sync:${kept}`]);

  // Only the sync of the space that was cleared is stopped.
  const release = hold(alice);
  const syncing = [alice.sync(left), alice.sync(kept)];
  await sent(alice, 2);
  void alice.clear(left);

  expect(alice.status(kept).status).toBe('syncing');

  release();
  await Promise.all(syncing);

  expect(alice.status(kept)).toEqual({
    status: 'synced',
    pending: 0,
    pulled: true,
    loaded: true,
  });
  expect([...browser.storage.values.keys()]).toEqual([`alice:sync:${kept}`]);

  // Used as a callback, it clears all, as it always did.
  const callback: (event: Event) => void = alice.clear;
  callback(new Event('click'));

  expect(browser.storage.values.size).toBe(0);
});

test('clear forgets that the last sync failed', async () => {
  const browser = stubBrowser();
  const alice = device('alice');
  const space = id();
  const release = hold(alice);
  release(new Response(null, { status: 403 }));
  await alice.sync(space);

  expect(alice.status(space).status).toBe('error');

  void alice.clear(space);

  expect(alice.status(space).status).toBe('synced');
  expect(browser.storage.values.size).toBe(0);
});

test.each([401, 503])(
  'a space cleared when its sync fails (%i) is not synced again',
  async (status) => {
    const browser = stubBrowser();
    const alice: ReturnType<typeof device> = createTestClient({
      name: 'alice',
      url: server.url,
      onError: () => alice.clear(),
    });
    const space = id();
    await alice.insert(space, 'projects', { name: 'Home' });
    const release = hold(alice);
    const syncing = alice.sync(space);
    await sent(alice, 1);
    void alice.sync(space);
    release(new Response(null, { status }));
    await syncing;
    await vi.advanceTimersByTimeAsync(60_000);

    expect(alice.requests).toHaveLength(1);
    expect(browser.storage.values.size).toBe(0);
    expect(alice.status(space).status).toBe('synced');
  },
);

test('a space that a listener clears when its sync fails is not synced again', async () => {
  const browser = stubBrowser();
  const alice = device('alice');
  const space = id();
  const release = hold(alice);
  const syncing = alice.sync(space);
  await sent(alice, 1);
  void alice.sync(space);
  alice.subscribe(space, () => {
    if (alice.status(space).status === 'error') {
      void alice.clear(space);
    }
  });
  release(new Response(null, { status: 401 }));
  await syncing;
  await vi.advanceTimersByTimeAsync(60_000);

  expect(alice.requests).toHaveLength(1);
  expect(browser.storage.values.size).toBe(0);
  expect(alice.status(space).status).toBe('synced');
});

test('uses the global fetch and logs to the console by default', async () => {
  stubBrowser();
  const fetch = vi.fn<typeof globalThis.fetch>(
    async () => new Response(null, { status: 500 }),
  );
  vi.stubGlobal('fetch', fetch);
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  const client = createSyncClient<TestEntities>({
    name: 'plain',
    url: '/sync',
  });
  const space = id();

  await client.sync(space);

  expect(fetch).toHaveBeenCalledWith(
    `/sync/${space}?since=0`,
    expect.any(Object),
  );
  expect(error).toHaveBeenCalledWith('Failed to sync:', new SyncHttpError(500));

  await client.insert(space, 'projects', { name: 'x'.repeat(51) });
  fetch.mockImplementation(async (_input, init?: RequestInit) =>
    init?.method === 'POST'
      ? Response.json({
          revision: 0,
          rejected: [
            {
              operationId: JSON.parse(String(init.body))[0].operationId,
              reason: 'Too long',
            },
          ],
        })
      : Response.json({ changes: [], cursor: 0, epoch: 0, hasMore: false }),
  );
  await client.sync(space);

  expect(error).toHaveBeenCalledWith(
    'The server refused a change:',
    'Too long',
    expect.objectContaining({ op: 'insert' }),
  );
});

test('works without a window, e.g. in tests', () => {
  vi.stubGlobal('window', undefined);
  vi.stubGlobal(
    'localStorage',
    new (class {
      getItem() {
        return null;
      }
    })(),
  );
  const client = createSyncClient<TestEntities>({
    name: 'plain',
    url: '/sync',
  });

  expect(client.rows('x', 'projects')).toEqual([]);
});

test('undefined fields do not clobber local values or earlier merged edits', async () => {
  stubBrowser();
  const alice = device('alice');
  const space = id();
  const task = await alice.insert(space, 'tasks', {
    projectId: null,
    title: 'Milk',
    done: false,
    dueAt: '2026-07-01T00:00:00.000Z',
  });
  await alice.sync(space);

  await alice.update(space, 'tasks', task.id, {
    title: 'Oat milk',
    dueAt: '2026-08-01T00:00:00.000Z',
  });
  // Merging a patch with an undefined field must keep the earlier edit and value.
  await alice.update(space, 'tasks', task.id, {
    done: true,
    dueAt: undefined,
  });

  expect(alice.get(space, 'tasks', task.id)).toEqual({
    ...task,
    title: 'Oat milk',
    done: true,
    dueAt: '2026-08-01T00:00:00.000Z',
  });

  await alice.sync(space);

  expect(alice.get(space, 'tasks', task.id)).toMatchObject({
    title: 'Oat milk',
    done: true,
    dueAt: '2026-08-01T00:00:00.000Z',
  });
});

test('Object.prototype property names are handled safely in local tables and pulls', async () => {
  stubBrowser();
  const alice = device('alice');
  const space = id();
  await alice.insert(space, 'projects', { name: 'Home' });

  expect(alice.get(space, 'projects', 'toString')).toBeUndefined();
  expect(alice.get(space, 'toString' as 'projects', 'x')).toBeUndefined();
  expect(
    await alice.update(space, 'projects', 'constructor', { name: 'Nope' }),
  ).toBeUndefined();

  // Pulling an entity named after an Object.prototype property creates an own table.
  alice.test.intercept = (request) =>
    request.method === 'GET'
      ? Response.json({
          changes: [
            {
              entity: 'toString',
              id: 'row1',
              op: 'upsert',
              data: { id: 'row1' },
            },
          ],
          cursor: 1,
          epoch: 0,
          hasMore: false,
        })
      : undefined;
  await alice.sync(space);

  expect(alice.get(space, 'toString' as 'projects', 'row1')).toEqual({
    id: 'row1',
  });
  expect(typeof Object.prototype.toString).toBe('function');
});

test('a no-op mutate or update does not write to storage or notify listeners', async () => {
  const browser = stubBrowser();
  const alice = device('alice');
  const space = id();
  const listener = vi.fn();
  alice.subscribe(space, listener);

  expect(
    await alice.update(space, 'projects', 'missing', { name: 'Nope' }),
  ).toBeUndefined();
  expect(browser.storage.values.size).toBe(0);
  expect(listener).not.toHaveBeenCalled();
});

test('a sync that finds nothing new does not write to storage or change the rows', async () => {
  const { storage } = stubBrowser();
  const alice = device('alice');
  const bob = device('bob');
  const space = id();
  const project = await alice.insert(space, 'projects', { name: 'Home' });
  await alice.sync(space);
  const rows = alice.rows(space, 'projects');
  const setItem = vi.spyOn(storage, 'setItem');

  await alice.sync(space);

  expect(alice.requests).toHaveLength(3);
  expect(setItem).not.toHaveBeenCalled();
  expect(alice.rows(space, 'projects')).toBe(rows);
  expect(alice.status(space).status).toBe('synced');

  await bob.sync(space);
  await bob.update(space, 'projects', project.id, { name: 'Cabin' });
  await bob.sync(space);
  await alice.sync(space);

  expect(alice.rows(space, 'projects')).toEqual([
    { ...project, name: 'Cabin' },
  ]);
});

test('a sync that finds nothing new shows what another tab wrote without an event', async () => {
  stubBrowser();
  const tab = device('alice');
  const other = device('alice');
  const bob = device('bob');
  const space = id();
  const project = await tab.insert(space, 'projects', { name: 'Home' });
  await tab.sync(space);
  await bob.sync(space);
  await bob.update(space, 'projects', project.id, { name: 'Cabin' });
  await bob.sync(space);

  // It pulls the change, so there is nothing left to pull for this tab.
  await other.sync(space);

  expect(tab.rows(space, 'projects')).toEqual([project]);

  await tab.sync(space);

  expect(tab.rows(space, 'projects')).toEqual([{ ...project, name: 'Cabin' }]);
});

test('a sync that finds nothing new drops an edit another tab has sent', async () => {
  stubBrowser();
  const tab = device('alice');
  const other = device('alice');
  const space = id();
  await tab.insert(space, 'projects', { name: 'Home' });
  await tab.sync(space);
  // This edit is refused, so the revision stays the same.
  await tab.insert(space, 'projects', { name: '' });

  await other.sync(space);

  expect(other.rejections).toHaveLength(1);
  expect(tab.status(space).pending).toBe(1);

  await tab.sync(space);

  expect(tab.status(space).pending).toBe(0);
  expect(tab.rows(space, 'projects')).toHaveLength(1);
});

test.each([
  ['has no epoch, from an older client', { epoch: undefined }],
  ['is not marked as pulled', { pulled: false }],
])(
  'a sync that finds nothing new saves a copy that %s',
  async (_name, change) => {
    const { storage } = stubBrowser();
    const alice = device('alice');
    const space = id();
    const key = `alice:sync:${space}`;
    await alice.insert(space, 'projects', { name: 'Home' });
    await alice.sync(space);
    const synced = JSON.parse(storage.getItem(key)!);
    storage.setItem(key, JSON.stringify({ ...synced, ...change }));

    await alice.sync(space);

    expect(JSON.parse(storage.getItem(key)!)).toEqual(synced);
    expect(alice.status(space).pulled).toBe(true);
  },
);

test('a sync that finds nothing new shows an edit from another tab that can not be sent', async () => {
  stubBrowser();
  const tab = device('alice');
  const other = device('alice');
  const space = id();
  const project = await tab.insert(space, 'projects', { name: 'Home' });
  await tab.sync(space);
  await other.update(space, 'projects', project.id, { name: 'Cabin' });
  tab.test.intercept = ({ method }) =>
    method === 'POST' ? new Response(null, { status: 403 }) : undefined;

  await tab.sync(space);

  expect(tab.status(space).pending).toBe(1);
  expect(tab.rows(space, 'projects')).toEqual([{ ...project, name: 'Cabin' }]);
});

test('changes are saved also when the cursor stays the same', async () => {
  stubBrowser();
  const alice = device('alice');
  const space = id();
  const project = await alice.insert(space, 'projects', { name: 'Home' });
  await alice.sync(space);
  const data = { ...project, name: 'Cabin' };
  alice.test.intercept = () =>
    Response.json({
      changes: [{ entity: 'projects', id: project.id, op: 'upsert', data }],
      cursor: 1,
      epoch: 0,
      hasMore: false,
    });

  await alice.sync(space);

  expect(alice.rows(space, 'projects')).toEqual([data]);
});

test('trailing slash on url and missing navigator work cleanly', async () => {
  stubBrowser();
  vi.stubGlobal('navigator', undefined);
  const alice = createTestClient({ name: 'alice', url: `${server.url}/` });
  const space = id();
  const project = await alice.insert(space, 'projects', { name: 'Home' });
  await alice.sync(space);

  expect(alice.rows(space, 'projects')).toEqual([project]);
});

test('push keeps edits visible if the server revision went backwards (backup restore)', async () => {
  stubBrowser();
  const alice = device('alice');
  const space = id();

  for (const name of ['A', 'B', 'C']) {
    await alice.insert(space, 'projects', { name });
  }
  await alice.sync(space);

  expect(alice.status(space)).toMatchObject({ pending: 0, pulled: true });

  // Simulate a server restored to an earlier revision where push returns rev 2 < cursor 3,
  // and the follow-up pull fails before resetting.
  const kept = await alice.insert(space, 'projects', { name: 'Kept' });
  alice.test.intercept = (request) =>
    request.method === 'POST'
      ? Response.json({ revision: 2, rejected: [] })
      : new Response(null, { status: 503 });
  await alice.sync(space);

  // The edit must still be visible locally instead of vanishing before the reset pull.
  expect(alice.get(space, 'projects', kept.id)).toEqual(kept);
});

test('pull handles multi-page migrated replacement, reset without advance, and corrupted state', async () => {
  const browser = stubBrowser();
  const alice = createTestClient({ name: 'alice', url: paged.url });
  const space = id();

  for (const name of ['A', 'B', 'C']) {
    await alice.insert(space, 'projects', { name });
  }
  await alice.sync(space);

  // Migrated space with pulled: true and no cursor; fail on page 2 -> pulled must become false.
  let gets = 0;
  const migrated = createTestClient({
    name: 'migrated',
    url: paged.url,
    migrate: {
      read: () => ({
        pulled: true,
        rows: {
          projects: [{ id: 'stale', name: 'Old' }, null as unknown as Row],
        },
        outbox: [
          {
            operationId: 'dup',
            entity: 'projects',
            id: id(),
            op: 'delete',
          },
          {
            operationId: 'dup',
            entity: 'projects',
            id: id(),
            op: 'delete',
          },
        ],
      }),
      remove: () => {},
    },
  });
  migrated.test.intercept = (request) => {
    if (request.method === 'GET' && ++gets === 2) {
      return new Response(null, { status: 503 });
    }
    return undefined;
  };
  await migrated.sync(space);

  expect(migrated.status(space)).toMatchObject({
    status: 'error',
    pulled: false,
  });

  // A reset response with hasMore: true and cursor 0 fails instead of looping forever.
  const broken = device('broken');
  broken.test.intercept = () =>
    Response.json({
      changes: [],
      cursor: 0,
      epoch: 1,
      hasMore: true,
      reset: true,
    });
  await broken.sync(id());

  expect(broken.errors).toEqual([new Error('Sync page did not advance')]);

  // Corrupted stored states (negative cursor, negative epoch, array rows, bad op data) recover cleanly.
  const badSpace = id();
  const key = `bad:sync:${badSpace}`;

  for (const raw of [
    { version: 1, cursor: -1, rows: {}, outbox: [] },
    { version: 1, cursor: 0, epoch: -1, rows: {}, outbox: [] },
    { version: 1, cursor: 0, rows: [], outbox: [] },
    {
      outbox: [
        {
          operationId: '1',
          entity: 'projects',
          id: 'a',
          op: 'insert',
          data: null,
        },
        {
          operationId: '2',
          entity: 'projects',
          id: 'b',
          op: 'update',
          data: [],
        },
      ],
    },
  ]) {
    browser.storage.setItem(key, JSON.stringify(raw));
    const recovered = device('bad');

    expect(recovered.rows(badSpace, 'projects')).toEqual([]);
    expect(recovered.status(badSpace).pending).toBe(0);
  }
});

test('clear aborts in-flight fetch signal and stops another tab before it sends requests', async () => {
  stubBrowser();
  const space = id();
  let capturedSignal: AbortSignal | undefined;
  let releaseFetch!: () => void;
  const aborting = createSyncClient<TestEntities>({
    name: 'aborting',
    url: server.url,
    events: false,
    onError: () => {},
    fetch: (_input, init) => {
      capturedSignal = init?.signal ?? undefined;
      return new Promise((resolve) => {
        releaseFetch = () =>
          resolve(
            Response.json({ changes: [], cursor: 0, epoch: 0, hasMore: false }),
          );
      });
    },
  });
  const run = aborting.sync(space);
  await vi.waitFor(() => expect(capturedSignal).toBeDefined());

  expect(capturedSignal!.aborted).toBe(false);

  void aborting.clear(space);

  expect(capturedSignal!.aborted).toBe(true);

  releaseFetch();
  await run;

  // Same when AbortSignal.any is unavailable (Safari < 17.4).
  const originalAny = AbortSignal.any;
  Object.defineProperty(AbortSignal, 'any', {
    value: undefined,
    configurable: true,
    writable: true,
  });
  try {
    capturedSignal = undefined;
    const fallbackRun = aborting.sync(space);
    await vi.waitFor(() => expect(capturedSignal).toBeDefined());

    expect(capturedSignal!.aborted).toBe(false);

    void aborting.clear(space);

    expect(capturedSignal!.aborted).toBe(true);

    releaseFetch();
    await fallbackRun;

    // Normal completion also cleans up listeners cleanly.
    capturedSignal = undefined;
    const cleanRun = aborting.sync(space);
    await vi.waitFor(() => expect(capturedSignal).toBeDefined());
    releaseFetch();
    await cleanRun;
  } finally {
    Object.defineProperty(AbortSignal, 'any', {
      value: originalAny,
      configurable: true,
      writable: true,
    });
  }

  // Another tab waiting on the sync-run lock aborts before sending HTTP when cleared without storage event.
  const tabA = device('shared');
  const tabB = device('shared');
  await tabA.insert(space, 'projects', { name: 'Home' });
  const releaseA = hold(tabA);
  const syncA = tabA.sync(space);
  await sent(tabA, 1);
  const syncB = tabB.sync(space);
  await vi.waitFor(() => expect(tabB.status(space).status).toBe('syncing'));
  // Clear in tabA (no storage event dispatched to tabB) and release tabA.
  void tabA.clear(space);
  releaseA();
  await Promise.all([syncA, syncB]);

  expect(tabB.requests).toEqual([]);
  expect(tabB.errors).toEqual([]);
});

test('sync avoids redundant store reads on idle sync, push, and multi-page pull', async () => {
  stubBrowser();
  const baseStore = localStorageStore('reads');
  let reads = 0;
  const store = {
    ...baseStore,
    get(spaceId: string) {
      reads++;
      return baseStore.get(spaceId);
    },
  };
  const alice = createTestClient({
    name: 'reads',
    user: 'alice',
    url: paged.url,
    store,
  });
  const space = id();

  // Seed 5 rows on the server so a fresh pull takes 3 pages (pageSize: 2).
  await engine.apply(
    space,
    Array.from({ length: 5 }, (_, index) => ({
      operationId: id(),
      entity: 'projects',
      id: id(),
      op: 'insert',
      data: { name: `Project ${index}` },
    })),
    { userId: 'bob' },
  );

  // First sync: 1 load for copy + 1 updateInRun to persist copy + 1 push check
  // + 3 pull page updates = 6 reads (down from 9 with loadInRun per page).
  reads = 0;
  await alice.sync(space);

  expect(alice.rows(space, 'projects')).toHaveLength(5);
  expect(reads).toBe(6);

  // Idle sync: 1 load for copy + 1 push check + 1 pull update = 3 reads (down from 4).
  reads = 0;
  await alice.sync(space);

  expect(reads).toBe(3);

  // Edit + sync: 1 load for copy + 1 push pick + 1 push settle + 1 pull update = 4 reads (down from 6).
  await alice.insert(space, 'projects', { name: 'Local' });
  reads = 0;
  await alice.sync(space);

  expect(alice.rows(space, 'projects')).toHaveLength(6);
  expect(reads).toBe(4);
});

test('a push that rejects an operation still sends edits added during onReject', async () => {
  stubBrowser();
  const space = id();
  const rejected: string[] = [];
  const client = createTestClient({
    name: 'reject-followup',
    user: 'alice',
    url: server.url,
    onReject(operation) {
      rejected.push(operation.id);
      if (rejected.length === 1) {
        void client.insert(space, 'projects', { name: 'Fallback' });
      }
    },
  });

  // Trigger a 413 rejection on a single oversized operation.
  await client.insert(space, 'projects', { name: 'Oversized' });
  client.test.intercept = (request) => {
    if (request.method === 'POST' && rejected.length === 0) {
      return new Response(null, { status: 413 });
    }
    return undefined;
  };

  await client.sync(space);

  expect(rejected).toHaveLength(1);
  expect(client.rows(space, 'projects')).toEqual([
    expect.objectContaining({ name: 'Fallback' }),
  ]);
  expect(client.status(space).pending).toBe(0);
});
