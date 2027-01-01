import { createServer } from 'node:http';
import { type AddressInfo } from 'node:net';

import {
  createPostgres,
  createRouter,
  errorHandler,
  Forbidden,
  MemoryEventStreamBackend,
  sql,
} from '@devmoods/express-extras';
import { type } from 'arktype';

import {
  brokenBackend,
  type Context,
  createTestEngine,
  entities,
  id,
  postgres,
  serve,
} from './utils.js';

import { type Operation } from '../index.js';
import {
  createSyncEngine,
  type InferEntities,
  Rejection,
  type SpaceChange,
} from '../server.js';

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

/** For engines with other entities than the usual ones. */
const typed = { postgres, authorize: (): Context => alice };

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

test('an operation that is twice in a push is applied once', async () => {
  const engine = createTestEngine();
  const space = id();
  const task = id();
  const rename = update('tasks', task, { title: 'Oat milk' });

  const result = await engine.apply(
    space,
    [
      insert('tasks', task, { title: 'Milk', done: false }),
      rename,
      update('tasks', task, { title: 'Soy milk' }),
      rename,
    ],
    alice,
  );

  expect(result).toEqual({ revision: 3, rejected: [] });
  expect(
    await postgres.get(sql`select title from tasks where id = ${task}`),
  ).toEqual({ title: 'Soy milk' });
});

test('a push that is sent twice at once is applied once', async () => {
  const engine = createTestEngine();
  const space = id();
  const task = id();
  const push = [
    insert('tasks', task, { title: 'Milk', done: false }),
    update('tasks', task, { title: 'Oat milk' }),
  ];
  await engine.apply(space, [], alice);
  const other = createPostgres({ url: postgres.connectionString });
  onTestFinished(() => other.end());

  // Both wait for the lock of the space, before one of them is applied.
  const { pushes } = await other.transaction(async () => {
    await other.query(sql`
      select 1 from sync_engine_spaces where space_id = ${space} for update
    `);
    const waitingPushes = [
      engine.apply(space, push, alice),
      engine.apply(space, push, alice),
    ];

    // Not in the transaction: there, PostgreSQL answers the same each time.
    await vi.waitFor(async () => {
      const { waiting } = await postgres.get<{ waiting: number }>(sql`
        select count(*)::int as waiting from pg_stat_activity
        where datname = current_database() and wait_event_type = 'Lock'
          and query like '%from sync_engine_spaces%'
      `);

      expect(waiting).toBe(2);
    }, 4_000);

    return { pushes: waitingPushes };
  });

  expect(await Promise.all(pushes)).toEqual([
    { revision: push.length, rejected: [] },
    { revision: push.length, rejected: [] },
  ]);
});

test('the ID of a refused operation can be used again, also in the same push', async () => {
  const engine = createTestEngine();
  const space = id();
  const task = insert('tasks', id(), { title: 'Milk', done: false });
  const subtask = insert('subtasks', id(), { taskId: task.id, title: 'Buy' });

  // The first time, the task is not there yet.
  const result = await engine.apply(space, [subtask, task, subtask], alice);

  expect(result).toEqual({
    revision: 2,
    rejected: [
      {
        operationId: subtask.operationId,
        reason: 'The tasks row does not exist',
      },
    ],
  });
  expect((await engine.pull(space, 0)).changes).toMatchObject([
    { entity: 'tasks', id: task.id },
    { entity: 'subtasks', id: subtask.id },
  ]);
});

test('an operation that changed nothing is not applied later', async () => {
  const engine = createTestEngine();
  const space = id();
  const task = id();
  const early = update('tasks', task, { title: 'Too early' });

  expect(await engine.apply(space, [early], alice)).toEqual({
    revision: 0,
    rejected: [],
  });

  await engine.apply(
    space,
    [insert('tasks', task, { title: 'Milk', done: false })],
    alice,
  );

  expect(await engine.apply(space, [early], alice)).toEqual({
    revision: 1,
    rejected: [],
  });
  expect(
    await postgres.get(sql`select title from tasks where id = ${task}`),
  ).toEqual({ title: 'Milk' });
});

test('a child that is changed and then deleted with its parent is pulled as deleted', async () => {
  const engine = createTestEngine();
  const space = id();
  const project = id();
  const task = id();
  const { revision } = await engine.apply(
    space,
    [
      insert('projects', project, { name: 'Home' }),
      insert('tasks', task, { projectId: project, title: 'Milk', done: false }),
    ],
    alice,
  );

  const result = await engine.apply(
    space,
    [update('tasks', task, { done: true }), remove('projects', project)],
    alice,
  );

  expect(result).toEqual({ revision: revision + 3, rejected: [] });
  expect(await engine.pull(space, revision)).toEqual({
    changes: [
      { entity: 'projects', id: project, op: 'delete' },
      { entity: 'tasks', id: task, op: 'delete' },
    ],
    cursor: revision + 3,
    epoch: 0,
    hasMore: false,
  });
});

test('a push saves operation IDs and the change log once, not per operation', async () => {
  const space = id();
  const tasks = Array.from({ length: 20 }, () => id());
  await createTestEngine().apply(
    space,
    tasks.map((task) => insert('tasks', task, { title: 'Milk', done: false })),
    alice,
  );
  const onLogStatement = vi.fn();
  const writer = createPostgres({
    url: postgres.connectionString,
    onLogStatement,
  });
  onTestFinished(() => writer.end());
  const engine = createTestEngine({ postgres: writer });
  const edits = tasks.map((task) => update('tasks', task, { done: true }));

  await engine.apply(space, edits, alice);

  // BEGIN, COMMIT and four for the push. Each edit has its savepoint, the
  // update and the release.
  expect(onLogStatement).toHaveBeenCalledTimes(6 + 3 * edits.length);

  onLogStatement.mockClear();
  await engine.apply(space, edits, alice);

  // Nothing is left to do for a push that is sent again.
  expect(onLogStatement).toHaveBeenCalledTimes(5);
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
  expect(result.rejected[2].reason).toBe('name must be at most 50 characters');
  // Without the values of the row, which Postgres gives as the detail.
  expect(result.rejected[3].reason).toBe(
    'null value in column "title" of relation "tasks" violates not-null constraint',
  );
  expect((await engine.pull(space, 0)).changes).toHaveLength(1);
});

test('rows in another space are off limits, and look like missing rows', async () => {
  const engine = createTestEngine();
  const mine = id();
  const task = id();
  await engine.apply(
    mine,
    [insert('tasks', task, { title: 'Mine', done: false })],
    alice,
  );

  // An update or delete does nothing, as for a row that never existed, so
  // the answer doesn't tell that another space has the ID.
  const other = id();
  const ghost = id();

  expect(
    await engine.apply(
      other,
      [update('tasks', task, { title: 'Yours' }), remove('tasks', task)],
      alice,
    ),
  ).toEqual(
    await engine.apply(
      other,
      [update('tasks', ghost, { title: 'Ghost' }), remove('tasks', ghost)],
      alice,
    ),
  );
  expect(await engine.pull(other, 0)).toEqual({
    changes: [],
    cursor: 0,
    epoch: 0,
    hasMore: false,
  });

  // IDs are unique across spaces, so an insert is rejected, without naming
  // the space.
  const result = await engine.apply(
    other,
    [insert('tasks', task, { title: 'Yours' })],
    alice,
  );

  expect(result.rejected.map((item) => item.reason)).toEqual([
    'The ID is already in use',
  ]);
  expect(
    await postgres.get(
      sql`select space_id, title, deleted_at from tasks where id = ${task}`,
    ),
  ).toEqual({ space_id: mine, title: 'Mine', deleted_at: null });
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

test('a parent can be the entity itself or loop back, and deletes still end', async () => {
  await postgres.query(`
    create table if not exists folders (
      id text primary key,
      space_id text not null,
      parent_id text,
      note_id text,
      updated_at timestamptz not null default now(),
      deleted_at timestamptz
    );
    create table if not exists notes (
      id text primary key,
      space_id text not null,
      folder_id text,
      updated_at timestamptz not null default now(),
      deleted_at timestamptz
    );
  `);
  const nullable = type('string | null');
  const folders = {
    table: 'folders',
    fields: { parentId: nullable, noteId: nullable },
  };
  const notes = { table: 'notes', fields: { folderId: nullable } };
  // A tree: folders in folders.
  const tree = createSyncEngine({
    ...typed,
    entities: {
      folders: { ...folders, parent: { entity: 'folders', field: 'parentId' } },
    },
  });
  // A loop over two entities: folders in notes in folders.
  const loop = createSyncEngine({
    ...typed,
    entities: {
      folders: { ...folders, parent: { entity: 'notes', field: 'noteId' } },
      notes: { ...notes, parent: { entity: 'folders', field: 'folderId' } },
    },
  });
  const space = id();
  const [a, b, c] = [id(), id(), id()];
  await tree.apply(
    space,
    [
      insert('folders', a, { parentId: null }),
      insert('folders', b, { parentId: a }),
      insert('folders', c, { parentId: b }),
      // The rows loop too: a is in c.
      update('folders', a, { parentId: c }),
    ],
    alice,
  );
  await tree.apply(space, [remove('folders', b)], alice);

  expect((await tree.pull(space, 4)).changes).toEqual([
    { entity: 'folders', id: b, op: 'delete' },
    { entity: 'folders', id: c, op: 'delete' },
    { entity: 'folders', id: a, op: 'delete' },
  ]);

  const other = id();
  const [note, folder] = [id(), id()];
  await loop.apply(
    other,
    [
      insert('notes', note, { folderId: null }),
      insert('folders', folder, { noteId: note }),
      update('notes', note, { folderId: folder }),
    ],
    alice,
  );
  await loop.apply(other, [remove('notes', note)], alice);

  expect((await loop.pull(other, 3)).changes).toEqual([
    { entity: 'notes', id: note, op: 'delete' },
    { entity: 'folders', id: folder, op: 'delete' },
  ]);
});

test('deleting a parent deletes all children and grandchildren in the space', async () => {
  const seen: SpaceChange[] = [];
  const engine = createTestEngine({
    onChange: (change) => {
      seen.push(change);
    },
  });
  const space = id();
  const otherSpace = id();
  const project = id();
  const otherProject = id();
  const tasks = Array.from({ length: 5 }, () => id());
  const alreadyDeletedTask = id();
  const otherSpaceTask = id();
  const subtasks = tasks.flatMap((taskId) => [
    { id: id(), taskId },
    { id: id(), taskId },
  ]);

  await engine.apply(
    otherSpace,
    [
      insert('projects', otherProject, { name: 'Other' }),
      insert('tasks', otherSpaceTask, {
        projectId: otherProject,
        title: 'Other task',
        done: false,
      }),
    ],
    alice,
  );

  const setup = await engine.apply(
    space,
    [
      insert('projects', project, { name: 'Big project' }),
      ...tasks.map((taskId, index) =>
        insert('tasks', taskId, {
          projectId: project,
          title: `Task ${index}`,
          done: false,
        }),
      ),
      insert('tasks', alreadyDeletedTask, {
        projectId: project,
        title: 'Already gone',
        done: false,
      }),
      ...subtasks.map((subtask, index) =>
        insert('subtasks', subtask.id, {
          taskId: subtask.taskId,
          title: `Subtask ${index}`,
        }),
      ),
      remove('tasks', alreadyDeletedTask),
    ],
    alice,
  );
  seen.length = 0;

  const querySpy = vi.spyOn(postgres, 'query');
  const allSpy = vi.spyOn(postgres, 'all');
  const deleted = await engine.apply(
    space,
    [remove('projects', project)],
    alice,
  );
  const expectedCount = 1 + tasks.length + subtasks.length;

  // One statement per child entity level (tasks, subtasks), not per row, and
  // one that looks up the operation ID.
  expect(allSpy).toHaveBeenCalledTimes(3);
  // The space, and the change log for all rows.
  expect(querySpy).toHaveBeenCalledTimes(2);

  expect(deleted).toEqual({
    revision: setup.revision + expectedCount,
    rejected: [],
  });

  const pulled = await engine.pull(space, setup.revision);

  expect(pulled.cursor).toBe(setup.revision + expectedCount);
  expect(pulled.changes).toHaveLength(expectedCount);
  expect(pulled.changes[0]).toEqual({
    entity: 'projects',
    id: project,
    op: 'delete',
  });

  const changeIndex = new Map(
    pulled.changes.map((change, index) => [
      `${change.entity}:${change.id}`,
      index,
    ]),
  );

  for (const subtask of subtasks) {
    expect(changeIndex.get(`tasks:${subtask.taskId}`)).toBeLessThan(
      changeIndex.get(`subtasks:${subtask.id}`)!,
    );
  }

  expect(seen).toHaveLength(1);
  expect(seen[0].revision).toBe(setup.revision + expectedCount);
  expect(seen[0].changes).toEqual(
    pulled.changes.map((change) => ({
      entity: change.entity,
      id: change.id,
      deleted: true,
      op: 'delete',
      fields: [],
    })),
  );

  // Rows in another space are untouched.
  expect((await engine.pull(otherSpace, 0)).changes).toEqual([
    expect.objectContaining({
      entity: 'projects',
      id: otherProject,
      op: 'upsert',
    }),
    expect.objectContaining({
      entity: 'tasks',
      id: otherSpaceTask,
      op: 'upsert',
    }),
  ]);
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

test('an up-to-date pull takes one query', async () => {
  const space = id();
  await createTestEngine().apply(
    space,
    [insert('tasks', id(), { title: 'Milk', done: false })],
    alice,
  );
  const onLogStatement = vi.fn();
  const reader = createPostgres({
    url: postgres.connectionString,
    onLogStatement,
  });
  onTestFinished(() => reader.end());
  const engine = createTestEngine({ postgres: reader });

  const page = await engine.pull(space, 1, 0);

  expect(page).toEqual({ changes: [], cursor: 1, epoch: 0, hasMore: false });
  expect(onLogStatement).toHaveBeenCalledTimes(1);
});

test('a pull of changes takes one query, and one for each entity in the page', async () => {
  const space = id();
  const project = id();
  await createTestEngine().apply(
    space,
    [
      insert('projects', project, { name: 'Home' }),
      insert('tasks', id(), { projectId: project, title: 'Milk', done: false }),
      insert('tasks', id(), { projectId: project, title: 'Eggs', done: false }),
    ],
    alice,
  );
  const onLogStatement = vi.fn();
  const reader = createPostgres({
    url: postgres.connectionString,
    onLogStatement,
  });
  onTestFinished(() => reader.end());
  const engine = createTestEngine({ postgres: reader });

  expect((await engine.pull(space, 2)).changes).toHaveLength(1);
  expect(onLogStatement).toHaveBeenCalledTimes(2);

  onLogStatement.mockClear();

  // With another epoch. The log is read from the start already.
  expect((await engine.pull(space, 0, 7)).changes).toHaveLength(3);
  expect(onLogStatement).toHaveBeenCalledTimes(3);
});

test.each([
  { since: 0, reads: 1, when: 'after the log' },
  { since: 0, reads: 2, when: 'after the rows of the first entity' },
  { since: 1, reads: 1, when: 'after the log, for a client with a copy' },
  { since: 9, reads: 1, when: 'before the log is read from the start' },
  { since: 9, reads: 2, when: 'after the log, for a client that starts over' },
  // Like a migration, see "Change data with SQL" in the README
  { since: 0, reads: 1, when: 'after the log', sql: true },
  { since: 0, reads: 2, when: 'after the rows of the first entity', sql: true },
])(
  'a pull gives one snapshot when a write comes $when (SQL: $sql)',
  async ({ since, reads, sql: withSql = false }) => {
    const writer = createTestEngine();
    const space = id();
    const project = id();
    const task = id();
    await writer.apply(
      space,
      [
        insert('projects', project, { name: 'Old' }),
        insert('tasks', task, { title: 'Old', done: false }),
        update('projects', project, { name: 'Old' }),
      ],
      alice,
    );
    const reader = createPostgres({ url: postgres.connectionString });
    onTestFinished(() => reader.end());
    const all = reader.all;
    let count = 0;
    vi.spyOn(reader, 'all').mockImplementation((async (
      ...args: Parameters<typeof all>
    ) => {
      const rows = await all(...args);
      if (++count === reads && withSql) {
        await postgres.transaction(async () => {
          await postgres.query(
            sql`update projects set name = 'New' where id = ${project}`,
          );
          await postgres.query(
            sql`update tasks set title = 'New' where id = ${task}`,
          );
          await postgres.query(sql`
            update sync_engine_spaces set epoch = epoch + 1
            where space_id = ${space}
          `);
        });
      } else if (count === reads) {
        await writer.apply(
          space,
          [
            update('projects', project, { name: 'New' }),
            update('tasks', task, { title: 'New' }),
          ],
          alice,
        );
      }
      return rows;
    }) as typeof all);

    const { changes, cursor, epoch } = await createTestEngine({
      postgres: reader,
    }).pull(space, since);

    expect(count).toBeGreaterThan(reads);

    const version = cursor === 3 && epoch === 0 ? 'Old' : 'New';

    expect(withSql ? [3] : [3, 5]).toContain(cursor);
    expect(
      Object.fromEntries(
        changes.map(({ entity, data }) => [entity, data?.name ?? data?.title]),
      ),
    ).toEqual({ projects: version, tasks: version });
  },
);

test('a cursor too large for a bigint starts over', async () => {
  const engine = createTestEngine();
  const space = id();
  await engine.apply(
    space,
    [insert('projects', id(), { name: 'Home' })],
    alice,
  );

  expect(await engine.pull(space, 1e30)).toMatchObject({
    changes: [{ entity: 'projects', op: 'upsert' }],
    cursor: 1,
    reset: true,
  });
});

test('a pull sees a change logged past the revision of the space', async () => {
  const engine = createTestEngine();
  const space = id();
  const task = id();
  await engine.apply(
    space,
    [insert('tasks', task, { title: 'Milk', done: false })],
    alice,
  );
  await postgres.query(sql`
    update sync_engine_changes set revision = 2 where space_id = ${space}
  `);

  const page = await engine.pull(space, 1, 0);

  expect(page).toMatchObject({
    changes: [{ id: task, op: 'upsert' }],
    cursor: 2,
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
  expect(() => createTestEngine({ pageSize: 0 })).toThrow(
    new RangeError('pageSize must be a positive integer'),
  );
  expect(() => createTestEngine({ pageSize: 1.5 })).toThrow(
    new RangeError('pageSize must be a positive integer'),
  );
  expect(() => createTestEngine({ batchSize: 0 })).toThrow(
    new RangeError('batchSize must be a positive integer'),
  );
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

test('an exception raised by a trigger rejects the operation', async () => {
  const engine = createTestEngine();
  const space = id();
  const task = id();
  const result = await engine.apply(
    space,
    [
      insert('tasks', task, { title: 'Paint', done: false }),
      insert('subtasks', id(), { taskId: task, title: 'Forbidden' }),
      insert('subtasks', id(), { taskId: task, title: 'Buy paint' }),
    ],
    alice,
  );

  expect(result.revision).toBe(2);
  expect(result.rejected.map((item) => item.reason)).toEqual([
    'That title is not allowed',
  ]);
});

test('malformed operations are rejected one by one', async () => {
  const engine = createTestEngine();
  const space = id();
  const result = await engine.apply(
    space,
    [
      { ...insert('projects', id(), { name: 'A' }), op: 'increment' as never },
      { ...insert('projects', id(), { name: 'B' }), data: ['B'] as never },
      { ...insert('projects', id(), { name: 'C' }), data: 'C' as never },
      {
        ...insert('projects', id(), { name: 'F' }),
        entity: ['projects'] as never,
      },
      {
        ...insert('projects', id(), { name: 'G' }),
        entity: { toString: 1 } as never,
      },
      {
        ...insert('projects', id(), { name: 'H' }),
        op: { toString: 1 } as never,
      },
      { ...insert('projects', id(), { name: 'D' }), operationId: '' },
      {
        ...insert('projects', id(), { name: 'E' }),
        operationId: 'x'.repeat(129),
      },
      { ...insert('projects', id(), { name: 'F' }), operationId: 'x\0' },
      insert('projects', id(), { name: 'Home' }),
    ],
    alice,
  );

  expect(result.revision).toBe(1);
  expect(result.rejected.map((item) => item.reason)).toEqual([
    'Unknown operation "increment"',
    'data must be an object',
    'data must be an object',
    'entity must be a string',
    'entity must be a string',
    'Unknown operation {"toString":1}',
    'Operation ID must have 1–128 characters',
    'Operation ID must have 1–128 characters',
    'Operation ID must not have null characters',
  ]);
});

test('read-only columns are pulled but cannot be written', async () => {
  const engine = createSyncEngine({
    ...typed,
    entities: {
      ...entities,
      projects: {
        ...entities.projects,
        readonly: { createdBy: type('string | null') },
      },
    },
  });

  expectTypeOf<InferEntities<typeof engine>['projects']>().toEqualTypeOf<
    { id: string } & { name: string } & { createdBy?: string | null }
  >();

  const space = id();
  const project = id();

  await engine.apply(
    space,
    [
      insert('projects', project, { name: 'Home', createdBy: 'mallory' }),
      update('projects', project, { createdBy: 'mallory' }),
    ],
    alice,
  );

  expect((await engine.pull(space, 0)).changes).toEqual([
    {
      entity: 'projects',
      id: project,
      op: 'upsert',
      data: { id: project, name: 'Home', createdBy: 'alice' },
    },
  ]);

  expect(() =>
    createSyncEngine({
      ...typed,
      entities: {
        ...entities,
        projects: { ...entities.projects, readonly: { name: type('string') } },
      },
    }),
  ).toThrow('name of projects is both a field and read-only');
});

test('beforeWrite can refuse a write and add columns to it', async () => {
  const writes: string[] = [];
  const engine = createSyncEngine({
    ...typed,
    entities: {
      ...entities,
      projects: {
        ...entities.projects,
        async beforeWrite(write) {
          const { spaceId, op: kind, id: rowId, data, context } = write;
          writes.push(`${kind} ${write.exists} ${JSON.stringify(data)}`);
          // It runs in the transaction, and can read the row as it is.
          const row = await postgres.first<{ created_by: string }>(sql`
            select created_by from projects where id = ${rowId} and space_id = ${spaceId}
          `);
          if (row && row.created_by !== context.userId) {
            throw new Rejection('Only the creator can change a project');
          }
          return kind === 'delete' ? undefined : { created_by: 'hook' };
        },
      },
    },
  });
  const space = id();
  const project = id();
  const other = id();
  const ghost = id();

  expect(
    await engine.apply(
      space,
      [
        insert('projects', project, { name: 'Home', extra: true }),
        insert('projects', other, { name: 'Cabin' }),
      ],
      alice,
    ),
  ).toEqual({ revision: 2, rejected: [] });
  expect(
    await postgres.get(
      sql`select created_by from projects where id = ${project}`,
    ),
  ).toEqual({ created_by: 'hook' });

  await postgres.query(sql`
    update projects set created_by = 'alice' where id in (${project}, ${other})
  `);

  const result = await engine.apply(
    space,
    [
      update('projects', project, { name: 'Bob was here' }),
      // An insert of a row that exists is an update of it.
      insert('projects', project, { name: 'Bob again' }),
      remove('projects', project),
    ],
    { userId: 'bob' },
  );

  expect(result.rejected.map((item) => item.reason)).toEqual([
    'Only the creator can change a project',
    'Only the creator can change a project',
    'Only the creator can change a project',
  ]);
  expect(
    await engine.apply(
      space,
      [
        update('projects', project, { name: 'House' }),
        update('projects', ghost, { name: 'Ghost' }),
        remove('projects', other),
      ],
      alice,
    ),
  ).toEqual({ revision: 4, rejected: [] });
  expect(
    await postgres.get(
      sql`select name, created_by from projects where id = ${project}`,
    ),
  ).toEqual({ name: 'House', created_by: 'hook' });
  expect(writes).toEqual([
    'insert false {"name":"Home"}',
    'insert false {"name":"Cabin"}',
    'update true {"name":"Bob was here"}',
    'insert true {"name":"Bob again"}',
    'delete true {}',
    'update true {"name":"House"}',
    'update false {"name":"Ghost"}',
    'delete true {}',
  ]);
});

test('beforeWrite supports delete columns, custom timestamps, undefined/protected columns, and treats rows in another space as missing', async () => {
  const customTime = new Date('2026-01-01T00:00:00.000Z');
  const hook = vi.fn(({ op: kind }: { op: string }) =>
    kind === 'delete'
      ? {
          created_by: 'deleter',
          deleted_at: customTime,
          updated_at: customTime,
        }
      : {
          id: 'ignored',
          space_id: 'ignored',
          created_by: 'hook',
          updated_at: customTime,
          extra: undefined as unknown as string,
        },
  );
  const engine = createSyncEngine({
    ...typed,
    entities: {
      ...entities,
      projects: {
        ...entities.projects,
        beforeWrite: hook,
      },
    },
  });
  const space = id();
  const otherSpace = id();
  const project = id();

  expect(
    await engine.apply(
      space,
      [insert('projects', project, { name: 'A' })],
      alice,
    ),
  ).toEqual({ revision: 1, rejected: [] });
  expect(
    await engine.apply(
      space,
      [update('projects', project, { name: 'B' })],
      alice,
    ),
  ).toEqual({ revision: 2, rejected: [] });

  // To beforeWrite, a row in another space doesn't exist, and it isn't
  // written.
  hook.mockClear();

  expect(
    await engine.apply(
      otherSpace,
      [
        update('projects', project, { name: 'Hacked' }),
        remove('projects', project),
      ],
      alice,
    ),
  ).toEqual({ revision: 0, rejected: [] });
  expect(hook.mock.calls.map(([args]) => args)).toMatchObject([
    { spaceId: otherSpace, op: 'update', id: project, exists: false },
    { spaceId: otherSpace, op: 'delete', id: project, exists: false },
  ]);
  expect(
    await postgres.get(
      sql`select name, created_by from projects where id = ${project}`,
    ),
  ).toEqual({ name: 'B', created_by: 'hook' });

  // Delete applies columns returned by beforeWrite without duplicating timestamps.
  expect(
    await engine.apply(space, [remove('projects', project)], alice),
  ).toEqual({ revision: 3, rejected: [] });

  const row = await postgres.get<{
    id: string;
    space_id: string;
    created_by: string;
    updated_at: Date;
    deleted_at: Date;
  }>(
    sql`select id, space_id, created_by, updated_at, deleted_at from projects where id = ${project}`,
  );

  expect(row).toEqual({
    id: project,
    space_id: space,
    created_by: 'deleter',
    updated_at: customTime,
    deleted_at: customTime,
  });
});

test('touch with a missing non-UUID id and pulling inside a transaction both work', async () => {
  const engine = createTestEngine();
  const space = id();
  const project = id();
  await engine.apply(
    space,
    [insert('projects', project, { name: 'Home' })],
    alice,
  );

  // Touching a missing non-UUID ID on a UUID-keyed table must not break pull().
  await engine.touch(space, [{ entity: 'projects', id: 'not-a-uuid' }]);

  expect(await engine.pull(space, 1)).toEqual({
    changes: [{ entity: 'projects', id: 'not-a-uuid', op: 'delete' }],
    cursor: 2,
    epoch: 0,
    hasMore: false,
  });

  // Calling pull() inside an existing caller transaction reuses that transaction.
  const pulled = await postgres.transaction(() => engine.pull(space, 0));

  expect(pulled).toEqual({
    changes: [
      {
        entity: 'projects',
        id: project,
        op: 'upsert',
        data: { id: project, name: 'Home' },
      },
    ],
    cursor: 2,
    epoch: 0,
    hasMore: false,
  });
});

test('onChange gets the saved changes, and its errors do not fail the write', async () => {
  const seen: SpaceChange[] = [];
  const engine = createTestEngine({
    onChange: (change) => {
      seen.push(change);
    },
  });
  const space = id();
  const project = id();
  const task = id();

  await engine.apply(
    space,
    [
      insert('projects', project, { name: 'Home' }),
      // A rejected operation changes nothing, also not what it deleted first.
      insert('projects', id(), { name: '' }),
      insert('tasks', task, {
        projectId: project,
        title: 'Paint',
        done: false,
      }),
    ],
    alice,
  );
  await engine.apply(space, [], alice);
  await engine.apply(space, [remove('projects', project)], alice);

  expect(seen).toEqual([
    {
      spaceId: space,
      revision: 2,
      context: alice,
      changes: [
        {
          entity: 'projects',
          id: project,
          deleted: false,
          op: 'insert',
          fields: ['name'],
        },
        {
          entity: 'tasks',
          id: task,
          deleted: false,
          op: 'insert',
          fields: ['projectId', 'title', 'done'],
        },
      ],
    },
    {
      spaceId: space,
      revision: 4,
      context: alice,
      changes: [
        {
          entity: 'projects',
          id: project,
          deleted: true,
          op: 'delete',
          fields: [],
        },
        { entity: 'tasks', id: task, deleted: true, op: 'delete', fields: [] },
      ],
    },
  ]);

  const broken = createTestEngine({
    onChange: () => Promise.reject(new Error('No push service')),
  });

  expect(
    await broken.apply(
      space,
      [insert('projects', id(), { name: 'Cabin' })],
      alice,
    ),
  ).toEqual({ revision: 5, rejected: [] });

  // In the caller's transaction, a failed query in it doesn't lose the write.
  const failing = createTestEngine({
    onChange: async () => {
      await postgres.query(sql`select 1 / 0`);
    },
  });
  const kept = id();
  await postgres.transaction(async () => {
    await failing.apply(
      space,
      [insert('projects', kept, { name: 'Boat' })],
      alice,
    );
  });

  expect(
    await postgres.first(sql`select name from projects where id = ${kept}`),
  ).toEqual({ name: 'Boat' });
});

test('onChange tells who changed what, by what happened to the row', async () => {
  const seen: SpaceChange<Context>[] = [];
  const engine = createSyncEngine({
    ...typed,
    entities: {
      projects: {
        ...entities.projects,
        beforeWrite({ op: operation, data }) {
          // What the hook adds is not a field from the client.
          data.added = true;
          return operation === 'delete' ? undefined : { created_by: 'hook' };
        },
      },
    },
    onChange(change) {
      seen.push(change);
    },
  });
  const space = id();
  const project = id();
  const bob = { userId: 'bob' };
  const created = insert('projects', project, { name: 'Home' });

  await engine.apply(
    space,
    [
      created,
      // The row exists now, so this insert is an update.
      insert('projects', project, { name: 'Cabin' }),
      // The same value is still a write. Unknown fields are not written.
      update('projects', project, { name: 'Cabin', createdBy: 'mallory' }),
      update('projects', project, {}),
    ],
    bob,
  );
  // Nothing happens in these: a retry, a row that is not there, and a write
  // to a deleted row.
  await engine.apply(
    space,
    [created, update('projects', id(), { name: 'Boat' })],
    alice,
  );
  await engine.apply(space, [remove('projects', project)], alice);
  await engine.apply(
    space,
    [insert('projects', project, { name: 'Again' })],
    bob,
  );

  const row = { entity: 'projects', id: project, deleted: false };

  expect(seen).toEqual([
    {
      spaceId: space,
      revision: 4,
      context: bob,
      changes: [
        { ...row, op: 'insert', fields: ['name'] },
        { ...row, op: 'update', fields: ['name'] },
        { ...row, op: 'update', fields: ['name'] },
        { ...row, op: 'update', fields: [] },
      ],
    },
    {
      spaceId: space,
      revision: 5,
      context: alice,
      changes: [{ ...row, deleted: true, op: 'delete', fields: [] }],
    },
  ]);
});

test('onChange gets what authorize returned for a push', async () => {
  const seen: SpaceChange<Context>[] = [];
  const engine = createTestEngine({
    onChange(change) {
      seen.push(change);
    },
  });
  const { url, close } = await serve(engine);

  try {
    const response = await fetch(`${url}/${id()}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-user': 'carol' },
      body: JSON.stringify([insert('projects', id(), { name: 'Home' })]),
    });

    expect(response.status).toBe(200);
    expect(seen.map((change) => change.context)).toEqual([{ userId: 'carol' }]);
  } finally {
    await close();
  }
});

test("in the caller's transaction, clients and onChange hear of changes when it commits", async () => {
  const backend = new MemoryEventStreamBackend();
  const seen: { revision: number; cursor: number; inTransaction: boolean }[] =
    [];
  const engine = createTestEngine({
    events: backend,
    onChange: async ({ revision }) => {
      // The changes are committed, so another connection sees them.
      const { cursor } = await engine.pull(space, 0);
      const inTransaction = postgres.getCurrentTransaction() !== null;
      seen.push({ revision, cursor, inTransaction });
    },
  });
  const space = id();
  const subscriber = await backend.createSubscriber();
  const messages: string[] = [];
  await subscriber.subscribe([`sync:${space}`], (message) =>
    messages.push(message),
  );

  await postgres.transaction(async () => {
    await engine.apply(
      space,
      [insert('projects', id(), { name: 'Home' })],
      alice,
    );
    await engine.touch(space);

    expect(messages).toEqual([]);
    expect(seen).toEqual([]);
  });

  expect(messages).toEqual([
    JSON.stringify({ revision: 1 }),
    JSON.stringify({ revision: 2 }),
  ]);
  expect(seen).toEqual([
    { revision: 1, cursor: 2, inTransaction: false },
    { revision: 2, cursor: 2, inTransaction: false },
  ]);

  // A rolled back write is not announced.
  await expect(
    postgres.transaction(async () => {
      await engine.apply(
        space,
        [insert('projects', id(), { name: 'Cabin' })],
        alice,
      );
      throw new Error('Changed my mind');
    }),
  ).rejects.toThrow('Changed my mind');
  expect(messages).toHaveLength(2);
  expect(seen).toHaveLength(2);

  subscriber.close();
});

test('touch makes clients pull rows that were written without the engine', async () => {
  const backend = new MemoryEventStreamBackend();
  const seen: SpaceChange[] = [];
  const engine = createTestEngine({
    events: backend,
    onChange: (change) => {
      seen.push(change);
    },
  });
  const space = id();
  const [changed, softDeleted, hardDeleted, added, moved] = [
    id(),
    id(),
    id(),
    id(),
    id(),
  ];
  const project = id();
  await engine.apply(
    space,
    [
      insert('projects', project, { name: 'Home' }),
      ...[changed, softDeleted, hardDeleted, moved].map((task) =>
        insert('tasks', task, { title: 'Before', done: false }),
      ),
    ],
    alice,
  );

  await postgres.query(sql`
    update tasks set title = 'After' where id = ${changed};
  `);
  await postgres.query(sql`
    update tasks set deleted_at = now() where id = ${softDeleted}
  `);
  await postgres.query(sql`delete from tasks where id = ${hardDeleted}`);
  await postgres.query(sql`
    update tasks set space_id = 'elsewhere' where id = ${moved}
  `);
  await postgres.query(sql`
    insert into tasks (id, space_id, title) values (${added}, ${space}, 'Added')
  `);

  expect((await engine.pull(space, 5)).changes).toEqual([]);

  seen.length = 0;
  const ids = [changed, softDeleted, hardDeleted, added, moved];

  expect(
    await engine.touch(
      space,
      // A row given twice is one change.
      [...ids, changed].map((task) => ({ entity: 'tasks', id: task })),
    ),
  ).toEqual({ revision: 10 });

  const pulled = await engine.pull(space, 5);

  expect(pulled.cursor).toBe(10);
  expect(
    Object.fromEntries(
      pulled.changes.map((change) => [
        change.id,
        change.op === 'upsert'
          ? (change.data as { title?: string }).title
          : change.op,
      ]),
    ),
  ).toEqual({
    [changed]: 'After',
    [softDeleted]: 'delete',
    [hardDeleted]: 'delete',
    [added]: 'Added',
    [moved]: 'delete',
  });
  expect(seen).toHaveLength(1);
  expect(seen[0].context).toBeUndefined();
  expect(seen[0].changes).toHaveLength(5);
  expect(seen[0].changes).toContainEqual({
    entity: 'tasks',
    id: hardDeleted,
    deleted: true,
    op: 'touch',
    fields: [],
  });

  // Without rows, it is every row in the space, and the ones clients have
  // that are gone from it.
  await postgres.query(sql`delete from tasks where id = ${changed}`);
  await postgres.query(sql`
    update tasks set space_id = 'elsewhere' where id = ${added}
  `);

  expect(await engine.touch(space)).toEqual({ revision: 14 });
  expect(
    Object.fromEntries(
      (await engine.pull(space, 10)).changes.map((change) => [
        change.id,
        change.op,
      ]),
    ),
  ).toEqual({
    [project]: 'upsert',
    [softDeleted]: 'delete',
    [changed]: 'delete',
    [added]: 'delete',
  });

  expect(await engine.touch(space, [])).toEqual({ revision: 14 });
  expect(await engine.touch(id())).toEqual({ revision: 0 });
  await expect(
    engine.touch(space, [{ entity: 'labels', id: 'x' }]),
  ).rejects.toThrow('Unknown entity labels');
});

test('prune forgets old operation IDs', async () => {
  const engine = createTestEngine();
  const space = id();
  const old = insert('projects', id(), { name: 'Old' });
  const recent = insert('projects', id(), { name: 'Recent' });
  await engine.apply(space, [old, recent], alice);
  await postgres.query(sql`
    update sync_engine_operations set created_at = now() - interval '100 days'
    where operation_id = ${old.operationId}
  `);

  const before = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000);

  expect((await engine.prune({ before })).operations).toBeGreaterThanOrEqual(1);
  expect(
    await postgres.all(sql`
      select operation_id from sync_engine_operations where space_id = ${space}
    `),
  ).toEqual([{ operation_id: recent.operationId }]);
});

describe('prune with deletedRows', () => {
  const before = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000);

  beforeEach(async () => {
    // Old rows from the other tests, so the counts are for one test.
    await createTestEngine().prune({ before, deletedRows: true });
  });

  /** A project with a task and a subtask, deleted 100 days ago. */
  async function deletedProject(engine: ReturnType<typeof createTestEngine>) {
    const space = id();
    const project = id();
    const task = id();
    const subtask = id();
    const taskInsert = insert('tasks', task, {
      projectId: project,
      title: 'Paint',
      done: false,
    });
    await engine.apply(
      space,
      [
        insert('projects', project, { name: 'Home' }),
        taskInsert,
        insert('subtasks', subtask, { taskId: task, title: 'Buy paint' }),
        remove('projects', project),
      ],
      alice,
    );

    for (const table of ['projects', 'tasks', 'subtasks']) {
      await postgres.query(sql`
        update ${sql.identifier(table)}
        set deleted_at = now() - interval '100 days' where space_id = ${space}
      `);
    }
    return { space, project, task, subtask, taskInsert };
  }

  /** The IDs in the tables, deleted or not. */
  async function storedIds(space: string) {
    const rows = await postgres.all<{ id: string }>(sql`
      select id::text as id from projects where space_id = ${space}
      union all select id from tasks where space_id = ${space}
      union all select id from subtasks where space_id = ${space}
    `);
    return rows.map((row) => row.id).sort();
  }

  test('deletes old deleted rows, parents and children, and clients still hear of it', async () => {
    const engine = createTestEngine();
    const { space, project, task, subtask } = await deletedProject(engine);
    const live = id();
    const recent = id();
    await engine.apply(
      space,
      [
        insert('projects', live, { name: 'Live' }),
        insert('projects', recent, { name: 'Deleted today' }),
        remove('projects', recent),
      ],
      alice,
    );
    const pulled = await engine.pull(space, 3);

    // Only when asked for.
    expect((await engine.prune({ before })).rows).toBe(0);
    expect(await storedIds(space)).toHaveLength(5);

    expect((await engine.prune({ before, deletedRows: true })).rows).toBe(3);
    expect(await storedIds(space)).toEqual([live, recent].sort());

    expect(await engine.pull(space, 3)).toEqual(pulled);
    expect(pulled.changes).toEqual(
      expect.arrayContaining([
        { entity: 'projects', id: project, op: 'delete' },
        { entity: 'tasks', id: task, op: 'delete' },
        { entity: 'subtasks', id: subtask, op: 'delete' },
      ]),
    );
    expect((await engine.prune({ before, deletedRows: true })).rows).toBe(0);
  });

  test('a pruned row is still deleted for clients that missed it', async () => {
    const exists: boolean[] = [];
    const engine = createTestEngine({
      entities: {
        ...entities,
        tasks: {
          ...entities.tasks,
          beforeWrite: (write: { exists: boolean }) => {
            exists.push(write.exists);
          },
        },
      } as typeof entities,
    });
    const { space, project, task, taskInsert } = await deletedProject(engine);
    await engine.prune({ before, deletedRows: true });
    exists.length = 0;
    const { cursor } = await engine.pull(space, 0);

    const stale = [
      // The operation ID is forgotten too.
      { ...taskInsert, operationId: id(), data: { title: 'Again' } },
      update('tasks', task, { title: 'Stale' }),
      remove('tasks', task),
      insert('tasks', id(), {
        projectId: project,
        title: 'Late',
        done: false,
      }),
    ];

    expect(await engine.apply(space, stale, alice)).toEqual({
      revision: cursor,
      rejected: [],
    });
    expect(exists).toEqual([false, false, false]);
    expect(await storedIds(space)).toEqual([]);
  });

  test('a row deleted with SQL is kept until touch logs it', async () => {
    const engine = createTestEngine();
    const space = id();
    const project = id();
    await engine.apply(
      space,
      [insert('projects', project, { name: 'Home' })],
      alice,
    );
    await postgres.query(sql`
      update projects set deleted_at = now() - interval '100 days'
      where id = ${project}
    `);

    await engine.prune({ before, deletedRows: true });

    expect(await storedIds(space)).toEqual([project]);

    await engine.touch(space);
    await engine.prune({ before, deletedRows: true });

    expect(await storedIds(space)).toEqual([]);
    expect((await engine.pull(space, 1)).changes).toEqual([
      { entity: 'projects', id: project, op: 'delete' },
    ]);
  });

  test('a row that was moved to another space is deleted in the old one', async () => {
    const engine = createTestEngine();
    const space = id();
    const task = id();
    await engine.apply(
      space,
      [insert('tasks', task, { title: 'Moved', done: false })],
      alice,
    );
    const moved = id();
    await postgres.query(sql`
      update tasks set space_id = ${moved} where id = ${task}
    `);
    await engine.touch(space);

    await engine.prune({ before, deletedRows: true });

    expect(await storedIds(moved)).toEqual([task]);
    expect(
      await engine.apply(
        space,
        [insert('tasks', task, { title: 'Stale', done: false })],
        alice,
      ),
    ).toEqual({ revision: 2, rejected: [] });
    expect(
      await postgres.get(sql`select title from tasks where id = ${task}`),
    ).toEqual({ title: 'Moved' });
  });

  test('an invalid date deletes nothing', async () => {
    const engine = createTestEngine();
    const { space } = await deletedProject(engine);

    await expect(
      engine.prune({ before: new Date('x'), deletedRows: true }),
    ).rejects.toThrow();
    expect(await storedIds(space)).toHaveLength(3);
  });

  test('a row that was deleted and brought back is kept, and can be written', async () => {
    const engine = createTestEngine();
    const { space, project } = await deletedProject(engine);
    await postgres.query(sql`
      update projects set deleted_at = null where id = ${project}
    `);

    await engine.prune({ before, deletedRows: true });
    await engine.apply(
      space,
      [insert('projects', project, { name: 'Back' })],
      alice,
    );

    expect(
      await postgres.get(sql`select name from projects where id = ${project}`),
    ).toEqual({ name: 'Back' });
  });

  test('nothing is deleted when a foreign key still points at a row', async () => {
    const engine = createTestEngine();
    const { space, project, taskInsert } = await deletedProject(engine);
    await postgres.query(sql`
      insert into tasks (id, space_id, project_id, title)
      values (${id()}, 'elsewhere', ${project}, 'Points at it')
    `);
    await postgres.query(sql`
      update sync_engine_operations set created_at = now() - interval '100 days'
      where operation_id = ${taskInsert.operationId}
    `);

    await expect(engine.prune({ before, deletedRows: true })).rejects.toThrow(
      'tasks_project_id_fkey',
    );
    expect(await storedIds(space)).toHaveLength(3);
    expect(
      await postgres.first(sql`
        select 1 from sync_engine_operations
        where operation_id = ${taskInsert.operationId}
      `),
    ).not.toBeNull();

    // Else it stops the other tests from pruning.
    await postgres.query(sql`delete from tasks where space_id = 'elsewhere'`);
  });

  test('works with other column types and names for the space', async () => {
    await postgres.query(`
      create table if not exists trips (
        id bigint primary key,
        trip_id uuid not null,
        updated_at timestamptz not null default now(),
        deleted_at timestamptz
      )
    `);
    const engine = createSyncEngine({
      ...typed,
      spaceColumn: 'trip_id',
      entities: { trips: { table: 'trips', fields: {} } },
    });
    const space = id();
    await engine.apply(
      space,
      [insert('trips', '12', {}), remove('trips', '12')],
      alice,
    );
    await postgres.query(sql`
      update trips set deleted_at = now() - interval '100 days'
    `);

    expect((await engine.prune({ before, deletedRows: true })).rows).toBe(1);
  });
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

    // A bad operation that can be told apart is rejected on its own.
    const mixed = await fetch(`${server.url}/${space}`, {
      method: 'POST',
      headers,
      body: JSON.stringify([
        { operationId: 'bad', entity: 'projects', id: id(), op: 'merge' },
        insert('projects', id(), { name: 'Cabin' }),
      ]),
    });

    expect(await mixed.json()).toEqual({
      revision: 3,
      rejected: [{ operationId: 'bad', reason: 'Unknown operation "merge"' }],
    });
    // There is no event stream without an event backend.
    expect(
      (await fetch(`${server.url}/${space}/events`, { headers })).status,
    ).toBe(404);

    await engine.close();
    await server.close();
  });

  test('apps can serve the event stream on a route of their own', async () => {
    const engine = createTestEngine({ events: new MemoryEventStreamBackend() });
    const app = createRouter();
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
