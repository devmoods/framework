/**
 * Deterministic simulation of `PostgresJobBackend`: workers that run jobs at
 * the same time, against a real Postgres, in an order a fast-check scheduler
 * picks. Queries time out, or lose their answer after Postgres ran them (a
 * claim, or the end of a job, that the worker does not know was saved), and
 * notifications are lost. The clock is virtual: the fake timers of the
 * workers and `now()` in Postgres move together. After the faults stop and
 * the clock moves on, every job that was added must have run to the end or
 * failed, and a job that was not added, as its key was taken, never runs.
 */
import { randomBytes } from 'node:crypto';

import { config } from '@devmoods/config';
import { createPostgres, type Postgres } from '@devmoods/postgres';
import * as fc from 'fast-check';

import { jobsOutOfModel } from './jobsOutOfModel.js';
import {
  type Fault,
  faultsArb,
  InjectedFault,
  schedulePostgres,
} from './jobsSimulation.js';

import { createJobs, type JobWorker } from '../jobs.js';
import { getLogger } from '../logger.js';
import { PostgresJobBackend, postgresJobsTableSql } from '../postgres-jobs.js';

const database = `express_extras_jobsim_${randomBytes(6).toString('hex')}`;
const serverUrl = new URL('/postgres', config.POSTGRES_URL).toString();
const url = new URL(`/${database}`, config.POSTGRES_URL).toString();
const start = Date.parse('2030-01-01T00:00:00Z');
const leaseMs = 3000;

let server: Postgres;
/** For the checks and the clock: not through the scheduler. */
let control: Postgres;
/** For the backend: through the scheduler. */
let postgres: Postgres;
let simulation: ReturnType<typeof schedulePostgres>;

beforeAll(async () => {
  server = createPostgres({ url: serverUrl });
  await server.query(`CREATE DATABASE ${database}`);
  control = createPostgres({ url });
  // now() in the schema sim reads the virtual clock. Put before pg_catalog
  // in the search_path, it is the now() of the backend, also in the
  // defaults of the table.
  await control.query(`
    CREATE SCHEMA sim;
    CREATE TABLE sim.clock (t timestamptz NOT NULL);
    INSERT INTO sim.clock VALUES (now());
    CREATE FUNCTION sim.now() RETURNS timestamptz LANGUAGE sql STABLE
      AS $$ SELECT t FROM sim.clock $$;
    SET LOCAL search_path = sim, pg_catalog, public;
    ${postgresJobsTableSql()}
  `);
  postgres = createPostgres({
    url,
    options: '-c search_path=sim,pg_catalog,public',
    // Room for every worker (see schedulePostgres()), and no timer that
    // closes idle clients.
    max: 20,
    idleTimeoutMillis: 0,
  });
  simulation = schedulePostgres(postgres);
});

afterAll(async () => {
  await postgres.end();
  await control.end();
  await server.query(`DROP DATABASE ${database} WITH (FORCE)`);
  await server.end();
});

let errors: unknown[] = [];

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
  errors = [];
  for (const name of ['jobs', 'postgres-jobs', 'default']) {
    const logger = getLogger(name);
    vi.spyOn(logger, 'error').mockImplementation((error) => {
      errors.push(error);
    });
    vi.spyOn(logger, 'warn').mockImplementation(() => {});
  }
});

afterEach(() => {
  vi.useRealTimers();
});

/** A run of a job that throws, as the test wants it to. */
class JobFails extends Error {}

type Step =
  | {
      kind: 'enqueue';
      /** Only one job with the key waits or runs. */
      key: 'a' | null;
      delayMs: number;
      /** How many runs throw before one works. */
      fails: number;
      /** No worker knows the job: it fails at once. */
      unknown: boolean;
    }
  | { kind: 'timer' };

const stepArb: fc.Arbitrary<Step> = fc.oneof(
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant('enqueue' as const),
      key: fc.constantFrom(null, 'a'),
      delayMs: fc.constantFrom(0, 0, 1500, 4000),
      fails: fc.oneof(
        { weight: 2, arbitrary: fc.constant(0) },
        fc.integer({ min: 1, max: 3 }),
      ),
      unknown: fc.oneof(
        { weight: 9, arbitrary: fc.constant(false) },
        fc.constant(true),
      ),
    }),
  },
  { weight: 2, arbitrary: fc.constant({ kind: 'timer' as const }) },
);

let run = 0;

/** Moves `now()` in Postgres to the fake time of the workers. */
const syncClock = () =>
  simulation.track(control.query('UPDATE sim.clock SET t = $1', [new Date()]));

/** Fires the next timer, and moves the clock of Postgres with it. */
async function nextTimer() {
  vi.advanceTimersToNextTimer();
  await syncClock();
}

/**
 * The setup of a run. One retry count for all jobs, and one key: the trace
 * check (specs/jobs) leaves out a backend with more.
 */
interface Setup {
  workers: number;
  concurrency: number;
  retry: number;
}

const setupArb: fc.Arbitrary<Setup> = fc.record({
  workers: fc.integer({ min: 1, max: 3 }),
  concurrency: fc.integer({ min: 1, max: 3 }),
  retry: fc.integer({ min: 0, max: 2 }),
});

async function simulate(
  scheduler: fc.Scheduler,
  { workers: workerCount, concurrency, retry }: Setup,
  steps: Step[],
  faults: Fault[],
  drops: boolean[],
) {
  run++;
  const queue = `queue-${run}`;
  vi.clearAllTimers();
  vi.setSystemTime(start + run * 3_600_000);
  await syncClock();
  errors.length = 0;

  const backend = new PostgresJobBackend(postgres, {
    leaseMs,
    idleMs: 5000,
    concurrency,
  });
  simulation.start(scheduler, faults, drops, (reason) =>
    jobsOutOfModel(backend, reason),
  );
  /** The runs of each job: how many, how many worked, and when they started. */
  const runs = new Map<
    number,
    { count: number; ok: number; startedAt: number[] }
  >();
  let running = 0;
  const { job } = createJobs({ queues: [queue], backend });
  const simJob = job(async function sim({
    id,
    fails,
  }: {
    id: number;
    fails: number;
  }) {
    const entry = runs.get(id) ?? { count: 0, ok: 0, startedAt: [] };
    runs.set(id, entry);
    const attempt = ++entry.count;
    entry.startedAt.push(Date.now());
    running++;
    try {
      await scheduler.schedule(Promise.resolve(), `job ${id} runs`);
      if (attempt <= fails) {
        throw new JobFails(`job ${id} fails`);
      }
      entry.ok++;
    } finally {
      running--;
    }
  });
  const workers: JobWorker[] = [];
  let passed = false;
  try {
    for (let i = 0; i < workerCount; i++) {
      const worker = backend.createWorker({ jobs: [simJob], queues: [queue] });
      workers.push(worker);
      await worker.start();
    }

    const enqueued: {
      id: number;
      step: Extract<Step, { kind: 'enqueue' }>;
      jid: string;
      added?: boolean;
      /** When it is due. */
      dueAt: number;
    }[] = [];

    async function perform(step: Step) {
      if (step.kind === 'timer') {
        await nextTimer();
        return;
      }
      const id = enqueued.length;
      const jid =
        step.key === null ? `job-${run}-${id}` : `sim:${run}:${step.key}`;
      const dueAt = Date.now() + step.delayMs;
      const entry: (typeof enqueued)[number] = { id, step, jid, dueAt };
      enqueued.push(entry);
      try {
        const added = await backend.enqueue({
          jid,
          key: step.key ?? undefined,
          jobName: step.unknown ? 'gone' : 'sim',
          args: { id, fails: step.fails },
          queue,
          retry,
          at: step.delayMs ? new Date(dueAt) : undefined,
        });
        entry.added = added;
      } catch (error) {
        errors.push(error);
      }
    }

    // The steps start in order, but a step does not wait for the one before
    // to end: the scheduler puts the queries between them.
    const performing = new Set<Promise<void>>();
    scheduler.scheduleSequence(
      steps.map((step) => ({
        label: JSON.stringify(step),
        builder: () => {
          const promise: Promise<void> = perform(step)
            .catch((error: unknown) => {
              errors.push(error);
            })
            .finally(() => performing.delete(promise));
          performing.add(promise);
          return Promise.resolve();
        },
      })),
    );
    await simulation.run();

    expect(performing.size).toBe(0);

    /** The clock moves on until every job has ended. */
    async function waitForJobs() {
      for (let i = 0; ; i++) {
        await simulation.run();
        const { ids } = (await control.first<{ ids: number[] | null }>(
          `SELECT array_agg((args->>'id')::int) AS ids FROM sim.express_extras_jobs
        WHERE queue = $1 AND failed_at IS NULL`,
          [queue],
        ))!;
        if (ids === null && running === 0) {
          return;
        }
        if (i === 500) {
          throw new Error(`Jobs that never end: ${ids?.join(', ')}`);
        }
        await nextTimer();
      }
    }

    // No more faults.
    simulation.setFaults([], []);
    await waitForJobs();

    const failed = new Set(
      (
        await control.all<{ id: number }>(
          `SELECT (args->>'id')::int AS id FROM sim.express_extras_jobs
        WHERE queue = $1 AND failed_at IS NOT NULL`,
          [queue],
        )
      ).map((row) => row.id),
    );

    for (const { id, step, added, dueAt } of enqueued) {
      const entry = runs.get(id);
      const label = `job ${id}: ${JSON.stringify(step)}`;
      // Another job with the key deletes this one when it is added after this
      // one failed. Steps do not wait for each other, so that can be one that
      // came before.
      const replaced = enqueued.some(
        (other) =>
          other.id !== id &&
          other.step.key === step.key &&
          other.added !== false,
      );
      const threw = step.unknown || (!!entry && entry.count > entry.ok);
      if (added === false) {
        // Its key was taken.
        expect(entry, `${label} was not added, but ran`).toBeUndefined();
        expect(failed.has(id), label).toBe(false);

        continue;
      }
      const succeeded = (entry?.ok ?? 0) > 0;

      for (const startedAt of entry?.startedAt ?? []) {
        expect(startedAt, `${label} ran too early`).toBeGreaterThanOrEqual(
          dueAt,
        );
      }
      // Added, or maybe added when the answer was lost: it ran to the end, or
      // failed after its retries.
      if (added || entry || failed.has(id)) {
        expect(
          succeeded ||
            failed.has(id) ||
            (step.key !== null && replaced && threw),
          `${label} never ended`,
        ).toBe(true);
      }

      expect(succeeded && failed.has(id), `${label} ended twice`).toBe(false);

      if (failed.has(id)) {
        // Only a job that no worker knows, or that threw on each try
        expect(
          step.unknown || entry!.count - entry!.ok > retry,
          `${label} failed too soon`,
        ).toBe(true);
      }
    }

    // No key is held now: a new job with it is added, and runs.
    const keys = [
      ...new Set(enqueued.flatMap(({ step }) => step.key ?? [])),
    ].sort();
    const again = Promise.all(
      keys.map((key) =>
        backend.enqueue({
          jid: `sim:${run}:${key}`,
          key,
          jobName: 'sim',
          args: { id: -1, fails: 0 },
          queue,
          retry,
        }),
      ),
    );
    await simulation.run();

    expect(await again).toEqual(keys.map(() => true));

    await waitForJobs();

    expect(runs.get(-1)?.ok ?? 0).toBe(keys.length);

    passed = true;
  } finally {
    // When a check failed, stop the workers anyway, and keep its error: each
    // worker has its own LISTEN session, and fast-check runs many failing
    // cases while it shrinks.
    if (!passed) {
      simulation.setFaults([], []);
      const stopping = Promise.allSettled(
        workers.map((worker) => worker.stop()),
      );
      // Not when the code never got done: stop() would wait for ever.
      if (
        await simulation.run().then(
          () => true,
          () => false,
        )
      ) {
        await stopping;
      }
    }
  }

  // The workers stop.
  const stopping = Promise.all(workers.map((worker) => worker.stop()));
  await simulation.run();
  await stopping;

  // Only the faults of the network, and the jobs that throw.
  expect(
    errors.filter(
      (error) =>
        !(error instanceof InjectedFault) &&
        !(error instanceof JobFails) &&
        !(error instanceof Error && error.message === 'Unknown job: gone'),
    ),
  ).toEqual([]);
}

test('every job that was added runs to the end or fails', async () => {
  await fc.assert(
    fc.property(
      fc.scheduler(),
      setupArb,
      fc.array(stepArb, { minLength: 1, maxLength: 25, size: 'max' }),
      faultsArb,
      // Half the runs lose no wakeup: the trace check leaves out the others.
      fc.oneof(
        fc.constant([]),
        fc.array(
          fc.oneof(
            { weight: 3, arbitrary: fc.constant(false) },
            fc.constant(true),
          ),
          { maxLength: 30 },
        ),
      ),
      simulate,
    ),
    // `specs/jobs/check.sh traces` checks each backend against the model,
    // which takes long for many.
    { numRuns: process.env.JOBS_TRACE_DIR ? 20 : 100 },
  );
}, 300_000);
