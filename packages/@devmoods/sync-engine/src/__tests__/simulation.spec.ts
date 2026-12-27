/**
 * Deterministic simulation: some devices edit one space and sync, over a
 * network that drops, repeats and refuses requests, in an order a
 * fast-check scheduler picks. After the network is quiet again, every device
 * must have what the server has, and no edit the server took may be lost.
 */
import * as fc from 'fast-check';

import { send, stubBrowser, type TestEntities } from './browser.js';
import {
  createNetwork,
  createTabs,
  type Fault,
  faultArb,
  InjectedFault,
  MemoryLocks,
} from './simulation.js';
import { createTestEngine, postgres, serve } from './utils.js';

import { createSyncClient, type Row, SyncHttpError } from '../client.js';

let server: Awaited<ReturnType<typeof serve>>;

beforeAll(async () => {
  server = await serve(createTestEngine());
});

afterAll(async () => {
  await server.close();
  await postgres.end();
});

beforeEach(() => {
  // Scheduled syncs and retries run only in a `timer` step.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});

afterEach(() => {
  vi.useRealTimers();
});

// Alice has the app open in two tabs of one browser.
const devices = ['alice', 'alice-tab', 'bob', 'carol'] as const;
type Device = (typeof devices)[number];
const browserOf = (device: Device) =>
  device === 'alice-tab' ? 'alice' : device;

const deviceArb = fc.constantFrom(...devices);
// '' and the long name break the server's rule for names, so it rejects them.
const nameArb = fc.constantFrom('Home', 'Cabin', 'Lake', '', 'x'.repeat(51));
// Picks one of the rows the device sees.
const pickArb = fc.nat({ max: 9 });

type Step =
  | { kind: 'insertProject'; device: Device; name: string }
  | { kind: 'renameProject'; device: Device; pick: number; name: string }
  | { kind: 'deleteProject'; device: Device; pick: number }
  | { kind: 'insertTask'; device: Device; pick: number; title: string }
  | { kind: 'toggleTask'; device: Device; pick: number }
  | { kind: 'deleteTask'; device: Device; pick: number }
  | { kind: 'sync'; device: Device }
  | { kind: 'timer' };

const stepArb: fc.Arbitrary<Step> = fc.oneof(
  {
    arbitrary: fc.record({
      kind: fc.constant('insertProject' as const),
      device: deviceArb,
      name: nameArb,
    }),
    weight: 2,
  },
  fc.record({
    kind: fc.constant('renameProject' as const),
    device: deviceArb,
    pick: pickArb,
    name: nameArb,
  }),
  fc.record({
    kind: fc.constant('deleteProject' as const),
    device: deviceArb,
    pick: pickArb,
  }),
  {
    arbitrary: fc.record({
      kind: fc.constant('insertTask' as const),
      device: deviceArb,
      // Past the end of the projects: a task without one.
      pick: pickArb,
      title: fc.constantFrom('Milk', 'Bread'),
    }),
    weight: 2,
  },
  fc.record({
    kind: fc.constant('toggleTask' as const),
    device: deviceArb,
    pick: pickArb,
  }),
  fc.record({
    kind: fc.constant('deleteTask' as const),
    device: deviceArb,
    pick: pickArb,
  }),
  {
    arbitrary: fc.record({
      kind: fc.constant('sync' as const),
      device: deviceArb,
    }),
    weight: 3,
  },
  fc.constant({ kind: 'timer' as const }),
);

const byId = (a: Row, b: Row) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** The rows of an entity, in a fixed order, so a seed picks the same row. */
const sorted = <T extends Row>(rows: T[]) => [...rows].sort(byId);

/** Errors from the faults the network makes, not from the client. */
const isInjected = (error: unknown) =>
  error instanceof InjectedFault ||
  (error instanceof SyncHttpError &&
    (error.status === 503 || error.status === 403));

async function simulate(
  scheduler: fc.Scheduler,
  steps: Step[],
  faults: Fault[],
  asyncStore: boolean,
) {
  const browser = stubBrowser({ locks: false });
  browser.navigator.locks = new MemoryLocks() as unknown as LockManager;
  vi.clearAllTimers();
  const tabs = createTabs(scheduler, { async: asyncStore });
  const network = createNetwork(scheduler);
  network.setFaults(faults);
  const space = crypto.randomUUID();
  // IDs that sort in the order they are made.
  const prefix = crypto.randomUUID().slice(0, 24);
  let counter = 0;
  const nextId = () => prefix + (counter++).toString(16).padStart(12, '0');

  const unexpected: unknown[] = [];
  /** Rows whose insert or delete was dropped: refused, or too large. */
  const droppedInserts = new Set<string>();
  const droppedDeletes = new Set<string>();
  const clients = Object.fromEntries(
    devices.map((device) => [
      device,
      createSyncClient<TestEntities>({
        name: browserOf(device),
        url: server.url,
        events: false,
        store: tabs(browserOf(device), device),
        fetch: network.fetch(device, browserOf(device)),
        onError: (error) => {
          if (!isInjected(error)) {
            unexpected.push(error);
          }
        },
        onReject: (operation) => {
          const key = `${operation.entity}:${operation.id}`;
          if (operation.op === 'insert') {
            droppedInserts.add(key);
          } else if (operation.op === 'delete') {
            droppedDeletes.add(key);
          }
        },
      }),
    ]),
  ) as Record<Device, ReturnType<typeof createSyncClient<TestEntities>>>;

  /** Inserted rows, with the project of a task. */
  const inserted = new Map<string, string | null>();
  const deleted = new Set<string>();
  /** Syncs and edits that were started, and if they are done. */
  const started: { step: string; done: boolean }[] = [];
  const track = (step: string, task: Promise<unknown>) => {
    const entry = { step, done: false };
    started.push(entry);
    void task
      .catch((error: unknown) => unexpected.push(error))
      .finally(() => {
        entry.done = true;
      });
  };

  const startSync = (device: Device) =>
    track(`sync ${device}`, clients[device].sync(space));

  async function perform(step: Step) {
    if (step.kind === 'timer') {
      vi.advanceTimersToNextTimer();
      return;
    }
    if (step.kind === 'sync') {
      return clients[step.device].sync(space);
    }
    const client = clients[step.device];
    const projects = sorted(client.rows(space, 'projects'));
    const tasks = sorted(client.rows(space, 'tasks'));
    switch (step.kind) {
      case 'insertProject': {
        const id = nextId();
        inserted.set(`projects:${id}`, null);
        await client.insert(space, 'projects', { id, name: step.name });
        return;
      }
      case 'renameProject': {
        const project = projects[step.pick % (projects.length || 1)];
        if (project) {
          await client.update(space, 'projects', project.id, {
            name: step.name,
          });
        }
        return;
      }
      case 'deleteProject': {
        const project = projects[step.pick % (projects.length || 1)];
        if (project) {
          deleted.add(`projects:${project.id}`);
          await client.delete(space, 'projects', project.id);
        }
        return;
      }
      case 'insertTask': {
        const id = nextId();
        const projectId = projects[step.pick]?.id ?? null;
        inserted.set(`tasks:${id}`, projectId && `projects:${projectId}`);
        await client.insert(space, 'tasks', {
          id,
          projectId,
          title: step.title,
          done: false,
          dueAt: null,
        });
        return;
      }
      case 'toggleTask': {
        const task = tasks[step.pick % (tasks.length || 1)];
        if (task) {
          await client.update(space, 'tasks', task.id, { done: !task.done });
        }
        return;
      }
      case 'deleteTask': {
        const task = tasks[step.pick % (tasks.length || 1)];
        if (task) {
          deleted.add(`tasks:${task.id}`);
          await client.delete(space, 'tasks', task.id);
        }
        return;
      }
    }
  }

  // The steps start in order, but the scheduler puts the network and the
  // store between them. A step does not wait for the one before to end: a
  // user can click again while the store still writes.
  scheduler.scheduleSequence(
    steps.map((step) => {
      const label = JSON.stringify(step);
      return {
        label,
        builder: () => {
          track(label, perform(step));
          return Promise.resolve();
        },
      };
    }),
  );
  await network.run();

  // The network is quiet now. Two rounds: each device sends its edits, then
  // each one gets the edits of the others.
  network.setFaults([]);
  for (let round = 0; round < 2; round++) {
    for (const device of devices) {
      startSync(device);
      await network.run();
    }
  }

  expect(unexpected).toEqual([]);
  expect(started.filter((entry) => !entry.done)).toEqual([]);

  // A new device, on a network without faults, gets what the server has.
  const witness = createSyncClient<TestEntities>({
    name: 'witness',
    url: server.url,
    events: false,
    fetch: (input, init) =>
      send(new URL(String(input)), {
        method: init?.method ?? 'GET',
        headers: { 'x-user': 'witness' },
      }),
  });
  await witness.sync(space);

  expect(witness.status(space).status).toBe('synced');

  const projects = sorted(witness.rows(space, 'projects'));
  const tasks = sorted(witness.rows(space, 'tasks'));

  for (const device of devices) {
    const client = clients[device];

    expect(client.status(space), device).toMatchObject({
      status: 'synced',
      pending: 0,
    });
    expect(sorted(client.rows(space, 'projects')), device).toEqual(projects);
    expect(sorted(client.rows(space, 'tasks')), device).toEqual(tasks);
  }

  // Deleted rows stay deleted, and a task goes with its project.
  const present = new Set([
    ...projects.map((row) => `projects:${row.id}`),
    ...tasks.map((row) => `tasks:${row.id}`),
  ]);

  for (const key of deleted) {
    if (!droppedDeletes.has(key)) {
      expect(present.has(key), `${key} was deleted`).toBe(false);
    }
  }
  for (const task of tasks) {
    if (task.projectId !== null) {
      expect(present.has(`projects:${task.projectId}`), task.id).toBe(true);
    }
  }

  // Every insert the server took is there, unless it was deleted since.
  for (const [key, project] of inserted) {
    // A task added to a project that is gone is dropped.
    if (
      droppedInserts.has(key) ||
      deleted.has(key) ||
      (project !== null && !present.has(project))
    ) {
      continue;
    }

    expect(present.has(key), `${key} was inserted`).toBe(true);
  }
}

test('devices on a bad network end up with what the server has', async () => {
  await fc.assert(
    fc.property(
      fc.scheduler(),
      fc.array(stepArb, { minLength: 10, maxLength: 40, size: 'max' }),
      fc.array(faultArb, { maxLength: 60, size: 'max' }),
      fc.boolean(),
      simulate,
    ),
    { numRuns: 50 },
  );
}, 120_000);
