import { randomUUID } from 'node:crypto';

import {
  type EventStreamBackend,
  getLogger,
  MemoryEventStreamBackend,
} from '@devmoods/express-extras';
import { testIsolation } from '@devmoods/postgres/vitest';
import { type LiveEventBus } from '@nkzw/fate/server';

import { createApp, createProject, createUser } from './utils.js';

import { postgres } from '../api/setup.js';
import { createSharedLiveEventBus, live } from '../fate/live.js';

const isolate = testIsolation(postgres);
const logger = getLogger();

/** What a fate bus gets for one object. */
function collect(bus: LiveEventBus, type: string, id: string) {
  const events: unknown[] = [];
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

/** Reads server-sent events from a fate live connection. */
async function openLive(
  url: string,
  headers: Record<string, string>,
  signal: AbortSignal,
) {
  const connectionId = randomUUID();
  const response = await fetch(
    `${url}/api/v1/fate/live?connectionId=${connectionId}`,
    {
      headers,
      signal,
    },
  );
  expect(response.status).toBe(200);
  const reader = response
    .body!.pipeThrough(new TextDecoderStream())
    .getReader();
  let buffer = '';

  return {
    connectionId,
    /** The data of the next event with this name. */
    async next(kind: string): Promise<any> {
      for (;;) {
        const end = buffer.indexOf('\n\n');
        if (end !== -1) {
          const block = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          const name = /^event: (.*)$/m.exec(block)?.[1];
          const data = /^data: (.*)$/m.exec(block)?.[1];
          if (name === kind && data) {
            return JSON.parse(data);
          }
          continue;
        }
        const { value, done } = await reader.read();
        if (done) {
          throw new Error('The live connection closed');
        }
        buffer += value;
      }
    },
  };
}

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
  const stream = await openLive(app.url, kari.headers, controller.signal);
  // Like the client: subscribe to the task with the fields on the screen
  const subscribed = await kari.client.post('/api/v1/fate/live', {
    headers: kari.headers,
    body: JSON.stringify({
      version: 1,
      connectionId: stream.connectionId,
      operations: [
        {
          id: 's1',
          kind: 'subscribe',
          type: 'Task',
          entityId: taskId,
          select: ['status', 'assignee.name'],
        },
      ],
    }),
  });
  expect(subscribed.jsonData).toMatchObject({ results: [{ ok: true }] });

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
}
