import {
  type EventStreamBackend,
  getLogger,
  MemoryEventStreamBackend,
  sql,
} from '@devmoods/express-extras';
import { testIsolation } from '@devmoods/postgres/vitest';
import { type LiveEventBus } from '@nkzw/fate/server';

import { type Browser, createApp, createProject, createUser } from './utils.js';

import { postgres } from '../api/setup.js';
import {
  createSharedLiveEventBus,
  live,
  publishTaskChanges,
} from '../fate/live.js';

const isolate = testIsolation(postgres);
const logger = getLogger();

/** Collect events in delivery order, optionally across several objects. */
function collect(
  bus: LiveEventBus,
  type: string,
  id: string,
  events: unknown[] = [],
) {
  const controller = new AbortController();
  bus.listen!(type, id, (event) => events.push(event), {
    signal: controller.signal,
  });
  onTestFinished(() => controller.abort());
  return events;
}

/** One app process, sharing `backend` with the others. */
async function startProcess(
  backend: EventStreamBackend,
  afterCommit = (hook: () => Promise<void>) => hook(),
) {
  const shared = createSharedLiveEventBus(backend, { afterCommit });
  await shared.resource.start!();
  onTestFinished(() => shared.resource.beforeShutdown!());
  return shared;
}

describe('the shared live bus', () => {
  test('gives the events of one process to the live views of all', async () => {
    const backend = new MemoryEventStreamBackend();
    const one = await startProcess(backend);
    const two = await startProcess(backend);
    const seen = collect(two.bus, 'Task', 't1');
    const listMembers: unknown[] = [];
    const controller = new AbortController();
    two.bus.listenConnection!(
      { procedure: 'Project.tasks', args: { id: 'p1' } },
      (event) => listMembers.push(event),
      { signal: controller.signal },
    );

    one.bus.update('Task', 't1', { changed: ['status'] });
    one.bus.connection('Project.tasks', { id: 'p1' }).appendNode('Task', 't2');
    await one.flush();

    expect(seen).toEqual([
      expect.objectContaining({
        type: 'update',
        id: 't1',
        changed: ['status'],
      }),
    ]);
    expect(listMembers).toEqual([
      expect.objectContaining({
        type: 'appendNode',
        id: 't2',
        nodeType: 'Task',
      }),
    ]);

    controller.abort();
  });

  test('flush and shutdown wait for a slow first publish', async () => {
    const backend = new MemoryEventStreamBackend();
    const process = await startProcess(backend);
    const slow = Promise.withResolvers<number>();
    vi.spyOn(backend, 'publish').mockReturnValueOnce(slow.promise);
    const done = vi.fn();

    process.bus.update('Task', 't1');
    process.bus.update('Task', 't2');
    const flushed = process.flush().then(done);
    const stopped = Promise.resolve(process.resource.beforeShutdown!()).then(
      done,
    );

    try {
      await new Promise((resolve) => setImmediate(resolve));

      expect(done).not.toHaveBeenCalled();
    } finally {
      slow.resolve(1);
    }

    await Promise.all([flushed, stopped]);

    expect(await process.flush()).toEqual([]);
  });

  test('closes the streams of one user in all processes', async () => {
    const backend = new MemoryEventStreamBackend();
    const one = await startProcess(backend);
    const two = await startProcess(backend);
    using tab = new DisposableStack();
    using otherTab = new DisposableStack();
    using otherUser = new DisposableStack();
    const ola = two.getStreamSession('ola', tab);
    const kari = two.getStreamSession('kari', otherUser);
    two.getStreamSession('ola', otherTab);
    otherTab.dispose();

    one.closeStreams('ola');
    await one.flush();

    expect(ola.signal.aborted).toBe(true);
    expect(kari.signal.aborted).toBe(false);
    // The rest goes by themselves, when the message is lost
    expect(ola.expiresAt).toBeLessThanOrEqual(Date.now() + 15 * 60 * 1000);

    // The old response finishes after Ola has connected again.
    using next = new DisposableStack();
    const reopened = two.getStreamSession('ola', next);
    tab.dispose();

    expect(reopened.signal.aborted).toBe(false);

    one.closeStreams('ola');
    await one.flush();

    expect(reopened.signal.aborted).toBe(true);
  });

  test('sends nothing for a change that was not saved', async () => {
    const backend = new MemoryEventStreamBackend();
    // Like a transaction that is rolled back: the hook never runs
    const process = await startProcess(backend, async () => {});
    const seen = collect(process.bus, 'Task', 't1');

    process.bus.update('Task', 't1');
    process.bus.delete('Task', 't1');
    await process.flush();

    expect(seen).toEqual([]);
  });

  test('drops what it can not read, and goes on', async () => {
    const backend = new MemoryEventStreamBackend();
    const process = await startProcess(backend);
    const seen = collect(process.bus, 'Task', 't1');
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});

    await backend.publish('fate', 'not json');
    await backend.publish(
      'fate',
      JSON.stringify({
        kind: 'connection',
        procedure: 'Project.tasks',
        method: 'dropTable',
        params: [],
      }),
    );
    process.bus.emit('Task', 't1');
    await process.flush();

    expect(warn.mock.calls.map(([message]) => message)).toEqual([
      'fate live: dropped a message that is not JSON',
      'fate live: unknown connection event',
    ]);
    expect(seen).toEqual([expect.objectContaining({ type: 'update' })]);
  });

  test('logs a publish that fails, and does not throw', async () => {
    const backend = new MemoryEventStreamBackend();
    const process = await startProcess(backend);
    const failure = new Error('connection lost');
    vi.spyOn(backend, 'publish').mockRejectedValueOnce(failure);
    const error = vi.spyOn(logger, 'error').mockImplementation(() => {});

    process.bus.update('Task', 't1');
    await process.flush();

    expect(error).toHaveBeenCalledWith(failure, 'fate live: could not publish');
    expect(await process.flush()).toEqual([]);
  });

  test('subscribes again when the subscription is lost', async () => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const backend = new MemoryEventStreamBackend();
    const process = await startProcess(backend);
    const seen = collect(process.bus, 'Task', 't1');
    vi.spyOn(logger, 'warn').mockImplementation(() => {});

    // Closes the subscribers, which get `onError`
    await backend.close();
    const reopened = new MemoryEventStreamBackend();
    vi.spyOn(backend, 'createSubscriber').mockImplementation((options) =>
      reopened.createSubscriber(options),
    );
    await vi.advanceTimersByTimeAsync(1000);

    await reopened.publish(
      'fate',
      JSON.stringify({ kind: 'update', type: 'Task', id: 't1' }),
    );

    expect(seen).toEqual([expect.objectContaining({ type: 'update' })]);
  });
});

/** A fate live stream, like the one a browser opens. */
async function openLive(url: string, browser: Browser, signal: AbortSignal) {
  const response = await fetch(`${url}/api/v1/fate/live`, {
    headers: browser.headers,
    signal,
  });

  if (response.status !== 200) {
    throw new Error(`The live stream answered ${response.status}`);
  }

  const reader = response
    .body!.pipeThrough(new TextDecoderStream())
    .getReader();
  let buffer = '';

  /** The data of the next event with this name. */
  async function read(kind: string): Promise<string> {
    for (;;) {
      const end = buffer.indexOf('\n\n');
      if (end !== -1) {
        const block = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const name = /^event: (.*)$/m.exec(block)?.[1];
        const data = /^data: (.*)$/m.exec(block)?.[1];
        if (name === kind && data) {
          return data;
        }
        continue;
      }
      const { value, done } = await reader.read();
      if (done) {
        throw new Error('The live connection closed');
      }
      buffer += value;
    }
  }

  // The server gives each stream a secret. Only who knows it can add
  // subscriptions to the stream.
  const secret = await read('ready');

  return {
    next: async (kind: string): Promise<any> => JSON.parse(await read(kind)),
    /** Subscribes, like the client does for the views on the screen. */
    async control(operations: Array<Record<string, unknown>>) {
      const { jsonData } = await browser.client.post('/api/v1/fate/live', {
        headers: browser.headers,
        body: JSON.stringify({ version: 4, connectionId: secret, operations }),
      });
      return jsonData as { results: any[] };
    },
  };
}

const refused = {
  ok: false,
  error: { code: 'FORBIDDEN', message: 'Live subscription refused.' },
};

test(
  'a live view sees the changes of others, and loses what it may not see',
  isolate.db(async () => {
    // Started and stopped in the test: the database is gone after it
    await live.resource.start!();
    try {
      await liveViewTest();
    } finally {
      await live.resource.beforeShutdown!();
    }
  }),
);

async function liveViewTest() {
  const app = await createApp();
  const [olaUser, kariUser] = [
    await createUser('Ola'),
    await createUser('Kari'),
  ];
  const ola = await app.open(olaUser);
  const kari = await app.open(kariUser);
  const projectId = await createProject(ola, kariUser);
  const { id: taskId } = await ola.mutate(
    'task.create',
    { projectId, title: 'Rake' },
    ['id'],
  );

  const controller = new AbortController();
  onTestFinished(() => controller.abort());
  const sessions = vi.spyOn(live, 'getStreamSession');
  const stream = await openLive(app.url, kari, controller.signal);
  const original = sessions.mock.results[0]!.value.signal;

  // Like the client: subscribe to the task with the fields on the screen
  expect(
    await stream.control([
      {
        id: 's1',
        kind: 'subscribe',
        type: 'Task',
        entityId: taskId,
        select: ['status', 'assignee.name'],
      },
    ]),
  ).toMatchObject({ results: [{ ok: true }] });

  await ola.mutate('task.update', {
    id: taskId,
    status: 'doing',
    assigneeId: olaUser.id,
  });

  expect(await stream.next('next')).toMatchObject({
    id: 's1',
    event: { data: { status: 'doing', assignee: { name: 'Ola' } } },
  });

  // Kari leaves the project. At the next change of what her view shows, it
  // is told the task is gone, and gets none of its data. (fate only reads
  // again for views that show a changed field.)
  const [project] = await ola.byId(
    'Project',
    [projectId],
    ['members.id', 'members.user.id'],
  );
  const membership = project.members.items.find(
    ({ node }: any) => node.user.id === kariUser.id,
  ).node;
  await kari.mutate('member.remove', { id: membership.id });
  await ola.mutate('task.update', { id: taskId, status: 'done' });

  const next = await stream.next('next');

  expect(next).toMatchObject({ id: 's1', event: { delete: true, id: taskId } });
  expect(JSON.stringify(next)).not.toContain('done');

  // The browser goes away. That is not an error. Closed here, before the
  // database goes.
  const error = vi.spyOn(logger, 'error');
  const open = await app.openConnections();
  controller.abort();
  await vi.waitFor(async () =>
    expect(await app.openConnections()).toBe(open - 1),
  );
  // The server has seen it close. Give the handler a turn to finish.
  await new Promise((resolve) => setImmediate(resolve));

  expect(error).not.toHaveBeenCalled();

  const reconnect = new AbortController();
  onTestFinished(() => reconnect.abort());
  await openLive(app.url, kari, reconnect.signal);

  expect(sessions.mock.results.at(-1)!.value.signal).not.toBe(original);
}

/** Starts the live bus for the test: the database is gone after it. */
async function withLive(test: () => Promise<void>) {
  await live.resource.start!();
  try {
    await test();
  } finally {
    await live.resource.beforeShutdown!();
  }
}

/** Ola owns a project with Kari on it, and Nils is not on it. */
async function setUpProject() {
  const app = await createApp();
  const users = {
    ola: await createUser('Ola'),
    kari: await createUser('Kari'),
    nils: await createUser('Nils'),
  };
  const ola = await app.open(users.ola);
  const projectId = await createProject(ola, users.kari);
  const { id: taskId } = await ola.mutate<{ id: string }>(
    'task.create',
    { projectId, title: 'Rake' },
    ['id'],
  );
  const controller = new AbortController();
  onTestFinished(() => controller.abort());
  const stream = async (user?: keyof typeof users) =>
    openLive(app.url, await app.open(user && users[user]), controller.signal);
  return { app, users, ola, projectId, taskId, stream };
}

test(
  'a live list gets the changes of others',
  isolate.db(() =>
    withLive(async () => {
      const { ola, projectId, stream } = await setUpProject();
      const kari = await stream('kari');

      // A list gets only its own events: the app sends no broadcasts to all
      // lists, and the policy refuses them
      expect(
        await kari.control([
          {
            id: 'l1',
            kind: 'subscribeConnection',
            procedure: 'Project.tasks',
            type: 'Task',
            args: { id: projectId },
            select: ['title'],
          },
        ]),
      ).toMatchObject({ results: [{ ok: true }] });

      const { id } = await ola.mutate<{ id: string }>(
        'task.create',
        { projectId, title: 'Paint' },
        ['id'],
      );

      expect(await kari.next('connection')).toMatchObject({
        id: 'l1',
        event: { type: 'appendNode', edge: { node: { id, title: 'Paint' } } },
      });
    }),
  ),
);

test(
  'listeners see the project deleted before its only task',
  isolate.db(async () => {
    const { ola, projectId, taskId } = await setUpProject();

    await withLive(async () => {
      const events: unknown[] = [];
      collect(live.bus, 'Project', projectId, events);
      collect(live.bus, 'Task', taskId, events);

      await ola.mutate('project.delete', { id: projectId });

      await vi.waitFor(() =>
        expect(events).toMatchObject([
          { type: 'delete', id: projectId },
          { type: 'delete', id: taskId },
        ]),
      );
    });
  }),
);

test(
  'each task gets its own event when a member leaves and the project is deleted',
  isolate.db(() =>
    withLive(async () => {
      const { ola, users, projectId } = await setUpProject();
      const member = await postgres.get<{ id: string }>(sql`
        SELECT id FROM project_members
        WHERE project_id = ${projectId} AND user_id = ${users.kari.id}
      `);
      const tasks = await postgres.all<{ id: string }>(sql`
        INSERT INTO tasks (project_id, title, assignee_id)
        SELECT ${projectId}, 'Paint bench ' || n, ${users.kari.id}
        FROM generate_series(1, 201) n
        RETURNING id
      `);
      const seen = tasks.map(({ id }) => collect(live.bus, 'Task', id));
      const queries = vi.spyOn(postgres, 'query');
      const publishes = () =>
        queries.mock.calls.filter(([statement]) =>
          (typeof statement === 'string' ? statement : statement.text).includes(
            'pg_notify',
          ),
        ).length;

      await ola.mutate('member.remove', { id: member.id });
      const removed = publishes();
      queries.mockClear();
      await ola.mutate('project.delete', { id: projectId });

      const expected = tasks.map(({ id }) => [
        { type: 'update', id, changed: ['assignee'] },
        { type: 'delete', id },
      ]);
      await vi.waitFor(() => expect(seen).toMatchObject(expected));

      // Two batches of tasks and one event for the membership or the project.
      expect([removed, publishes()]).toEqual([3, 3]);
    }),
  ),
);

test(
  'task notifications wait for commit and a failed batch does not stop the next',
  isolate.db(() =>
    withLive(async () => {
      const tasks = Array.from({ length: 201 }, () => ({
        id: crypto.randomUUID(),
      }));
      const last = tasks.at(-1)!.id;
      const seen = collect(live.bus, 'Task', last);
      const queries = vi.spyOn(postgres, 'query');
      const rollback = new Error('rollback');

      await expect(
        postgres.transaction(() => {
          publishTaskChanges(tasks, 'delete');
          throw rollback;
        }),
      ).rejects.toBe(rollback);

      expect(queries).not.toHaveBeenCalled();

      const failure = new Error('connection lost');
      const error = vi.spyOn(logger, 'error').mockImplementation(() => {});
      await postgres.transaction(() => {
        postgres
          .getCurrentTransaction()!
          .trace({ step: 'outOfModel', reason: 'query() is mocked' });
        queries.mockRejectedValueOnce(failure);
        publishTaskChanges(tasks, 'delete');
      });

      expect(error).toHaveBeenCalledExactlyOnceWith(
        failure,
        'fate live: could not publish',
      );

      await vi.waitFor(() =>
        expect(seen).toMatchObject([{ type: 'delete', id: last }]),
      );
    }),
  ),
);

function subscribeTask(entityId: string, index: number) {
  return {
    id: String(index),
    kind: 'subscribe',
    type: 'Task',
    entityId,
    select: ['title'],
  };
}

test(
  'a board checks each task for the viewer on this request',
  isolate.db(() =>
    withLive(async () => {
      const { ola, projectId, taskId, stream, users } = await setUpProject();
      const other = await createProject(ola);
      const hidden = await ola.mutate<{ id: string }>(
        'task.create',
        { projectId: other, title: 'Paint' },
        ['id'],
      );
      const second = await ola.mutate<{ id: string }>(
        'task.create',
        { projectId, title: 'Sweep' },
        ['id'],
      );
      const kari = await stream('kari');
      const nils = await stream('nils');
      const tasks = [
        ...[taskId, hidden.id, second.id, 'invalid', taskId].map(subscribeTask),
        {
          id: 'comments',
          kind: 'subscribeConnection',
          procedure: 'Task.comments',
          type: 'Comment',
          args: { id: taskId },
          select: ['body'],
        },
      ];
      const reads = vi.spyOn(postgres, 'all');

      const [member, stranger] = await Promise.all([
        kari.control(tasks),
        nils.control(tasks),
      ]);

      expect(member.results).toMatchObject([
        { ok: true },
        refused,
        { ok: true },
        refused,
        { ok: true },
        { ok: true },
      ]);
      expect(stranger.results).toMatchObject(tasks.map(() => refused));
      expect(reads).toHaveBeenCalledTimes(2);

      await postgres.query(sql`
        DELETE FROM project_members
        WHERE project_id = ${projectId} AND user_id = ${users.kari.id}
      `);
      const again = await kari.control(tasks);

      expect(again.results).toMatchObject(tasks.map(() => refused));
    }),
  ),
);

test(
  'a failed task lookup refuses subscriptions and the next request tries again',
  isolate.db(() =>
    withLive(async () => {
      const { taskId, stream } = await setUpProject();
      const kari = await stream('kari');
      const tasks = [taskId, crypto.randomUUID()].map(subscribeTask);
      const failure = new Error('connection lost');
      const error = vi.spyOn(logger, 'error').mockImplementation(() => {});
      const reads = vi.spyOn(postgres, 'all').mockRejectedValue(failure);

      const failed = await kari.control(tasks);
      reads.mockRestore();

      expect(failed.results).toMatchObject([refused, refused]);
      expect(error).toHaveBeenCalledWith(failure, 'fate resolver failed');

      const retry = await kari.control(tasks);

      expect(retry.results).toMatchObject([{ ok: true }, refused]);
    }),
  ),
);

test(
  'live views are only for those who may see them',
  isolate.db(() =>
    withLive(async () => {
      const { users, projectId, taskId, stream } = await setUpProject();
      const task = {
        kind: 'subscribe',
        type: 'Task',
        entityId: taskId,
        select: ['title'],
      };
      const tasks = {
        kind: 'subscribeConnection',
        procedure: 'Project.tasks',
        type: 'Task',
        args: { id: projectId },
        select: ['title'],
      };
      const openTasks = (id: string) => ({
        kind: 'subscribeConnection',
        procedure: 'User.openTasks',
        type: 'Task',
        args: { id },
        select: ['title'],
      });

      // Nils is not on the project
      const nils = await stream('nils');

      expect(
        await nils.control([
          { id: '1', ...task },
          { id: '2', ...tasks },
          // A root list has no owner to check
          {
            id: '3',
            kind: 'subscribeConnection',
            procedure: 'projects',
            type: 'Project',
            select: ['title'],
          },
        ]),
      ).toMatchObject({ results: [refused, refused, refused] });

      // Kari may see Ola, but not the tasks of Ola
      const kari = await stream('kari');

      expect(
        await kari.control([
          { id: '1', ...task },
          { id: '2', ...openTasks(users.ola.id) },
          { id: '3', ...openTasks(users.kari.id) },
        ]),
      ).toMatchObject({ results: [{ ok: true }, refused, { ok: true }] });

      await expect(stream()).rejects.toThrow('answered 401');
    }),
  ),
);

test(
  'to delete a passkey closes the live views of that user',
  isolate.db(() =>
    withLive(async () => {
      const { app, users, ola, taskId, stream } = await setUpProject();
      const task = {
        id: 's1',
        kind: 'subscribe',
        type: 'Task',
        entityId: taskId,
        select: ['status'],
      };
      // Somebody else with a session of Kari, and Ola
      const thief = await app.open(users.kari);
      const controller = new AbortController();
      onTestFinished(() => controller.abort());
      const thiefStream = await openLive(app.url, thief, controller.signal);
      await thiefStream.control([task]);
      const olaStream = await stream('ola');
      await olaStream.control([task]);

      const kari = await app.open(users.kari);
      const response = await kari.client.delete('/api/v1/passkeys/any', {
        headers: kari.headers,
      });

      expect(response.status).toBe(204);
      await expect(thiefStream.next('next')).rejects.toThrow(
        'The live connection closed',
      );
      await expect(openLive(app.url, thief, controller.signal)).rejects.toThrow(
        'answered 401',
      );

      await ola.mutate('task.update', { id: taskId, status: 'doing' });

      expect(await olaStream.next('next')).toMatchObject({
        id: 's1',
        event: { data: { status: 'doing' } },
      });
    }),
  ),
);

test(
  'refuses a live stream with a connection id in the URL',
  isolate.db(async () => {
    // An old client: anyone with the URL could add subscriptions to it
    const app = await createApp();
    const browser = await app.open(await createUser('Ola'));
    const response = await fetch(
      `${app.url}/api/v1/fate/live?connectionId=${crypto.randomUUID()}`,
      { headers: browser.headers },
    );

    expect(response.status).toBe(400);
  }),
);
