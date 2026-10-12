import { createServer } from 'node:http';
import { type AddressInfo } from 'node:net';

import {
  errorHandler,
  Forbidden,
  MemoryEventStreamBackend,
  sql,
} from '@devmoods/express-extras';
import { type } from 'arktype';
import express from 'express';

import {
  brokenBackend,
  createTestEngine,
  entities,
  id,
  postgres,
  serve,
} from './utils.js';

import { type Operation } from '../index.js';
import { createSyncEngine, type InferEntities } from '../server.js';

afterAll(async () => {
  await postgres.end();
});

let operationCount = 0;
const op = <T extends Omit<Operation, 'operationId'>>(operation: T) => ({
  operationId: `op-${++operationCount}-${id()}`,
  ...operation,
});
const insert = (entity: string, rowId: string, data: object) =>
  op({ entity, id: rowId, op: 'insert' as const, data: { ...data } });
const update = (entity: string, rowId: string, data: object) =>
  op({ entity, id: rowId, op: 'update' as const, data: { ...data } });
const remove = (entity: string, rowId: string) =>
  op({ entity, id: rowId, op: 'delete' as const });

const alice = { userId: 'alice' };

test('the row types are inferred from the fields', () => {
  const engine = createTestEngine();
  expectTypeOf<InferEntities<typeof engine>['tasks']>().toEqualTypeOf<
    { id: string } & {
      projectId: string | null;
      title: string;
      done: boolean;
      dueAt: string | null;
    }
  >();
});

test('applies inserts, updates and deletes, and pulls the current rows', async () => {
  const engine = createTestEngine();
  const space = id();
  const project = id();
  const task = id();

  expect(
    await engine.apply(
      space,
      [
        insert('projects', project, { name: 'Home' }),
        insert('tasks', task, {
          projectId: project,
          title: 'Milk',
          done: false,
        }),
        update('tasks', task, { done: true }),
      ],
      alice,
    ),
  ).toEqual({ revision: 3, rejected: [] });

  // A row that changed twice is sent once, as it is now.
  expect(await engine.pull(space, 0)).toEqual({
    changes: [
      {
        entity: 'projects',
        id: project,
        op: 'upsert',
        data: { id: project, name: 'Home' },
      },
      {
        entity: 'tasks',
        id: task,
        op: 'upsert',
        data: {
          id: task,
          projectId: project,
          title: 'Milk',
          done: true,
          dueAt: null,
        },
      },
    ],
    cursor: 3,
    epoch: 0,
    hasMore: false,
  });

  // An update only writes the fields it has.
  await engine.apply(
    space,
    [update('tasks', task, { title: 'Oat milk' })],
    alice,
  );
  const row = await postgres.get<{ title: string; done: boolean }>(
    sql`select title, done from tasks where id = ${task}`,
  );
  expect(row).toEqual({ title: 'Oat milk', done: true });

  // Defaults are only set on new rows, and only from the server.
  await engine.apply(
    space,
    [update('projects', project, { name: 'Cabin', createdBy: 'mallory' })],
    { userId: 'bob' },
  );
  expect(
    await postgres.get(
      sql`select name, created_by from projects where id = ${project}`,
    ),
  ).toEqual({ name: 'Cabin', created_by: 'alice' });

  await engine.apply(space, [remove('tasks', task)], alice);
  expect(await engine.pull(space, 5)).toEqual({
    changes: [{ entity: 'tasks', id: task, op: 'delete' }],
    cursor: 6,
    epoch: 0,
    hasMore: false,
  });
});

test('an operation is applied once', async () => {
  const engine = createTestEngine();
  const space = id();
  const operation = insert('projects', id(), { name: 'Home' });

  expect(await engine.apply(space, [operation], alice)).toEqual({
    revision: 1,
    rejected: [],
  });
  expect(await engine.apply(space, [operation, operation], alice)).toEqual({
    revision: 1,
    rejected: [],
  });
});

test('server code can write without operation IDs or a user', async () => {
  const engine = createTestEngine();
  const space = id();
  const project = id();

  await engine.apply(
    space,
    [
      {
        entity: 'projects',
        id: project,
        op: 'insert',
        data: { name: 'Import' },
      },
    ],
    { userId: null },
  );
  // A field set to undefined is left alone.
  await engine.apply(
    space,
    [
      {
        entity: 'projects',
        id: project,
        op: 'update',
        data: { name: undefined },
      },
    ],
    { userId: null },
  );
  expect(
    await postgres.get(
      sql`select name, created_by from projects where id = ${project}`,
    ),
  ).toEqual({ name: 'Import', created_by: null });
});

test('deletion wins over writes from clients that missed it', async () => {
  const engine = createTestEngine();
  const space = id();
  const project = id();

  await engine.apply(
    space,
    [
      insert('projects', project, { name: 'Home' }),
      remove('projects', project),
    ],
    alice,
  );
  expect(
    await engine.apply(
      space,
      [
        update('projects', project, { name: 'Stale' }),
        insert('projects', project, { name: 'Stale' }),
        remove('projects', project),
      ],
      alice,
    ),
  ).toEqual({ revision: 2, rejected: [] });
  expect(
    await postgres.get(sql`select name from projects where id = ${project}`),
  ).toEqual({ name: 'Home' });
});

test('refused operations are rejected one by one, and the rest are applied', async () => {
  const engine = createTestEngine();
  const space = id();
  const project = id();
  const operations = [
    insert('labels', id(), { name: 'Unknown entity' }),
    insert('projects', 'not-a-uuid', { name: 'Bad ID' }),
    insert('projects', id(), { name: 'x'.repeat(51) }),
    // The database refuses a task without a title.
    insert('tasks', id(), { done: false }),
    insert('projects', project, { name: 'Home' }),
  ];

  const result = await engine.apply(space, operations, alice);

  expect(result.revision).toBe(1);
  expect(result.rejected.map((item) => item.operationId)).toEqual(
    operations.slice(0, 4).map((operation) => operation.operationId),
  );
  expect(result.rejected[0].reason).toBe('Unknown entity labels');
  expect(result.rejected[1].reason).toMatch(/UUID/);
  expect(result.rejected[2].reason).toBe(
    'name must be at most length 50 (was 51)',
  );
  expect(result.rejected[3].reason).toMatch(/null value in column "title"/);
  expect((await engine.pull(space, 0)).changes).toHaveLength(1);
});

test('rows in another space are off limits', async () => {
  const engine = createTestEngine();
  const task = id();
  await engine.apply(
    id(),
    [insert('tasks', task, { title: 'Mine', done: false })],
    alice,
  );

  const other = id();
  const result = await engine.apply(
    other,
    [
      insert('tasks', task, { title: 'Yours' }),
      update('tasks', task, { title: 'Yours' }),
      remove('tasks', task),
    ],
    alice,
  );
  expect(result.rejected.map((item) => item.reason)).toEqual([
    'The row belongs to another space',
    'The row belongs to another space',
    'The row belongs to another space',
  ]);

  // Rows that never existed: nothing happens.
  expect(
    await engine.apply(
      other,
      [update('tasks', id(), { title: 'Ghost' }), remove('tasks', id())],
      alice,
    ),
  ).toEqual({ revision: 0, rejected: [] });
});

test('children need their parent in the space, and are deleted with it', async () => {
  const engine = createTestEngine();
  const space = id();
  const project = id();
  const task = id();
  const subtask = id();
  const loose = id();

  const result = await engine.apply(
    space,
    [
      insert('tasks', id(), { projectId: id(), title: 'Orphan', done: false }),
      insert('projects', project, { name: 'Home' }),
      insert('tasks', task, {
        projectId: project,
        title: 'Paint',
        done: false,
      }),
      insert('subtasks', subtask, { taskId: task, title: 'Buy paint' }),
      // A nullable parent may be empty.
      insert('tasks', loose, { projectId: null, title: 'Loose', done: false }),
    ],
    alice,
  );
  expect(result.rejected.map((item) => item.reason)).toEqual([
    'The projects row does not exist',
  ]);
  expect(result.revision).toBe(4);

  await engine.apply(space, [remove('projects', project)], alice);
  expect(await engine.pull(space, 4)).toMatchObject({
    changes: [
      { entity: 'projects', id: project, op: 'delete' },
      { entity: 'tasks', id: task, op: 'delete' },
      { entity: 'subtasks', id: subtask, op: 'delete' },
    ],
    cursor: 7,
  });

  // A client that missed the delete can't add to the deleted project.
  expect(
    await engine.apply(
      space,
      [
        insert('tasks', id(), {
          projectId: project,
          title: 'Late',
          done: false,
        }),
      ],
      alice,
    ),
  ).toEqual({ revision: 7, rejected: [] });
});

test('pulls page through changes and skip deletes when starting from scratch', async () => {
  const engine = createTestEngine({ pageSize: 2 });
  const space = id();
  const tasks = [id(), id(), id(), id()];

  await engine.apply(
    space,
    [
      ...tasks.map((task, index) =>
        insert('tasks', task, { title: `Task ${index}`, done: false }),
      ),
      remove('tasks', tasks[1]),
      remove('tasks', tasks[3]),
    ],
    alice,
  );

  // Starting from scratch, deletes are skipped and the cursor moves past them.
  const first = await engine.pull(space, 0);
  expect(first.changes.map((change) => change.id)).toEqual([
    tasks[0],
    tasks[2],
  ]);
  expect(first).toMatchObject({ cursor: 6, hasMore: false });

  const fromStart = await engine.pull(space, 1);
  expect(fromStart).toMatchObject({ cursor: 5, hasMore: true });
  expect(fromStart.changes).toEqual([
    expect.objectContaining({ id: tasks[2], op: 'upsert' }),
    { entity: 'tasks', id: tasks[1], op: 'delete' },
  ]);
  expect(await engine.pull(space, 5)).toMatchObject({
    changes: [{ entity: 'tasks', id: tasks[3], op: 'delete' }],
    cursor: 6,
    hasMore: false,
  });
});

test('clients start over after a restore or when the epoch changes', async () => {
  const engine = createTestEngine();
  const space = id();
  const task = id();
  await engine.apply(
    space,
    [insert('tasks', task, { title: 'Milk', done: false })],
    alice,
  );

  // A cursor from the future: the database was restored from a backup.
  expect(await engine.pull(space, 10, 0)).toMatchObject({
    changes: [expect.objectContaining({ id: task })],
    cursor: 1,
    reset: true,
  });

  // Bumping the epoch makes every client pull again, e.g. after a backfill.
  await postgres.query(
    sql`update sync_engine_spaces set epoch = 1 where space_id = ${space}`,
  );
  expect(await engine.pull(space, 1, 0)).toMatchObject({
    changes: [expect.objectContaining({ id: task })],
    epoch: 1,
    reset: true,
  });
  expect(await engine.pull(space, 1, 1)).toEqual({
    changes: [],
    cursor: 1,
    epoch: 1,
    hasMore: false,
  });

  // A space nobody has written to yet is empty.
  expect(await engine.pull(id(), 0)).toEqual({
    changes: [],
    cursor: 0,
    epoch: 0,
    hasMore: false,
  });
});

test('changes to entities the engine no longer syncs, or to rows that are gone, are skipped', async () => {
  const engine = createTestEngine();
  const space = id();
  const gone = id();
  await engine.apply(
    space,
    [
      insert('projects', id(), { name: 'Home' }),
      insert('tasks', gone, { title: 'Gone', done: false }),
    ],
    alice,
  );
  await postgres.query(sql`delete from tasks where id = ${gone}`);
  await postgres.query(sql`
    insert into sync_engine_changes (space_id, entity, entity_id, revision, deleted)
    values (${space}, 'labels', 'x', 3, false)
  `);
  expect(await engine.pull(space, 0)).toMatchObject({
    changes: [expect.objectContaining({ entity: 'projects' })],
    cursor: 3,
  });
  expect(await engine.pull(space, 1)).toMatchObject({
    changes: [{ entity: 'tasks', id: gone, op: 'delete' }],
  });
});

test('invalid configurations throw', () => {
  expect(() =>
    createTestEngine({
      entities: {
        ...entities,
        tasks: {
          ...entities.tasks,
          parent: { entity: 'lists', field: 'projectId' },
        },
      },
    }),
  ).toThrow('Unknown parent entity lists');
  expect(() =>
    createTestEngine({
      entities: {
        ...entities,
        tasks: {
          ...entities.tasks,
          parent: { entity: 'projects', field: 'listId' },
        },
      },
    }),
  ).toThrow('listId is not a field of tasks');
});

test('other errors fail the whole push', async () => {
  const engine = createSyncEngine({
    postgres,
    authorize: () => ({}),
    entities: {
      notes: { table: 'missing_table', fields: { text: type('string') } },
    },
  });
  const space = id();
  await expect(
    engine.apply(space, [insert('notes', id(), { text: 'Hi' })], {}),
  ).rejects.toThrow('relation "missing_table" does not exist');
  expect(await engine.pull(space, 0)).toMatchObject({ cursor: 0 });
});

test('clients are notified of changes, and a failed notification is not an error', async () => {
  const backend = new MemoryEventStreamBackend();
  const engine = createTestEngine({ events: backend });
  const space = id();
  const subscriber = await backend.createSubscriber();
  const messages: string[] = [];
  await subscriber.subscribe([`sync:${space}`], (message) =>
    messages.push(message),
  );

  await engine.apply(
    space,
    [insert('projects', id(), { name: 'Home' })],
    alice,
  );
  // No change, no notification.
  await engine.apply(space, [], alice);
  expect(messages).toEqual([JSON.stringify({ revision: 1 })]);
  subscriber.close();

  const broken = createTestEngine({ events: brokenBackend });
  expect(
    await broken.apply(
      space,
      [insert('projects', id(), { name: 'Cabin' })],
      alice,
    ),
  ).toEqual({ revision: 2, rejected: [] });
});

describe('the router', () => {
  test('pulls and pushes for authorized users', async () => {
    const accesses: string[] = [];
    const engine = createTestEngine({
      authorize: ({ spaceId, access, req }) => {
        accesses.push(access);
        if (spaceId === 'secret') {
          throw Forbidden();
        }
        return { userId: req.get('x-user') ?? null };
      },
    });
    const server = await serve(engine);
    const space = id();
    const headers = { 'x-user': 'alice', 'content-type': 'application/json' };
    const operation = insert('projects', id(), { name: 'Home' });

    const pushed = await fetch(`${server.url}/${space}`, {
      method: 'POST',
      headers,
      body: JSON.stringify([operation]),
    });
    expect(pushed.status).toBe(200);
    expect(await pushed.json()).toEqual({ revision: 1, rejected: [] });

    // An update without data only marks the row as changed.
    const touched = await fetch(`${server.url}/${space}`, {
      method: 'POST',
      headers,
      body: JSON.stringify([
        {
          operationId: id(),
          entity: 'projects',
          id: operation.id,
          op: 'update',
        },
      ]),
    });
    expect(await touched.json()).toEqual({ revision: 2, rejected: [] });

    const pulled = await fetch(`${server.url}/${space}?since=0&epoch=0`, {
      headers,
    });
    expect(await pulled.json()).toMatchObject({ cursor: 2, epoch: 0 });
    const fresh = await fetch(`${server.url}/${space}`, { headers });
    expect(await fresh.json()).toMatchObject({ cursor: 2 });
    expect(accesses).toEqual(['write', 'write', 'read', 'read']);

    expect((await fetch(`${server.url}/secret`, { headers })).status).toBe(403);
    expect(
      (await fetch(`${server.url}/${'x'.repeat(129)}`, { headers })).status,
    ).toBe(400);
    expect(
      (await fetch(`${server.url}/${space}?since=-1`, { headers })).status,
    ).toBe(400);
    const malformed = await fetch(`${server.url}/${space}`, {
      method: 'POST',
      headers,
      body: JSON.stringify([{ op: 'insert', entity: 'projects' }]),
    });
    expect(malformed.status).toBe(400);
    // There is no event stream without an event backend.
    expect(
      (await fetch(`${server.url}/${space}/events`, { headers })).status,
    ).toBe(404);

    await engine.close();
    await server.close();
  });

  test('apps can serve the event stream on a route of their own', async () => {
    const engine = createTestEngine({ events: new MemoryEventStreamBackend() });
    const app = express();
    app.get(
      '/stream',
      engine.eventStream((req) => req.query.listId),
    );
    app.use(errorHandler());
    const server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const { port } = server.address() as AddressInfo;
    const space = id();

    const response = await fetch(
      `http://localhost:${port}/stream?listId=${space}`,
      {
        headers: { 'x-user': 'alice' },
      },
    );
    const reader = response
      .body!.pipeThrough(new TextDecoderStream())
      .getReader();
    expect((await reader.read()).value).toBe('retry: 10000\n');
    await engine.apply(
      space,
      [insert('projects', id(), { name: 'Home' })],
      alice,
    );
    expect((await reader.read()).value).toBe(
      'event: data\ndata: {"revision":1}\n\n',
    );
    expect(
      (
        await fetch(`http://localhost:${port}/stream`, {
          headers: { 'x-user': 'alice' },
        })
      ).status,
    ).toBe(400);

    await engine.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    expect(() => createTestEngine().eventStream(() => space)).toThrow(
      'eventStream needs the events option',
    );
  });

  test('streams change events to authorized users', async () => {
    const engine = createTestEngine({ events: new MemoryEventStreamBackend() });
    const server = await serve(engine);
    const space = id();

    expect((await fetch(`${server.url}/${space}/events`)).status).toBe(401);

    const response = await fetch(`${server.url}/${space}/events`, {
      headers: { 'x-user': 'alice' },
    });
    expect(response.headers.get('content-type')).toBe('text/event-stream');
    const reader = response
      .body!.pipeThrough(new TextDecoderStream())
      .getReader();
    expect((await reader.read()).value).toBe('retry: 10000\n');

    await engine.apply(
      space,
      [insert('projects', id(), { name: 'Home' })],
      alice,
    );
    expect((await reader.read()).value).toBe(
      'event: data\ndata: {"revision":1}\n\n',
    );

    await engine.close();
    expect((await reader.read()).value).toBe(
      'event: close\ndata: shutdown\n\n',
    );
    await server.close();
  });
});
