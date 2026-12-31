import { randomBytes, randomUUID } from 'node:crypto';
import * as diagnosticsChannel from 'node:diagnostics_channel';

import { config } from '@devmoods/config';
import { metrics } from '@devmoods/observability';
import { createPostgres, type Postgres } from '@devmoods/postgres';

import { jobsOutOfModel } from './jobsOutOfModel.js';
import { checkPermanentJobError } from './permanentJobError.js';

import { useJobId } from '../context.js';
import { createJobWorker, createJobs, type JobWorker } from '../jobs.js';
import { getLogger } from '../logger.js';
import {
  PostgresJobBackend,
  type PostgresJobBackendOptions,
  type PostgresJobsTraceEvent,
  postgresJobsTraceChannel,
  postgresJobsMigrationSql,
  postgresJobsTableDiff,
  postgresJobsTableSql,
} from '../postgres-jobs.js';

const database = `express_extras_jobs_${randomBytes(6).toString('hex')}`;
const serverUrl = new URL('/postgres', config.POSTGRES_URL).toString();
const url = new URL(`/${database}`, config.POSTGRES_URL).toString();
const table = 'jobs_test';
let server: Postgres;
let postgres: Postgres;
const workers = new Set<JobWorker>();

beforeAll(async () => {
  server = createPostgres({ url: serverUrl });
  await server.query(`CREATE DATABASE ${database}`);
  postgres = createPostgres({ url });
  await postgres.query(postgresJobsTableSql({ table }));
  await postgres.query(postgresJobsTableSql());
});

afterEach(async () => {
  for (const worker of workers) {
    await worker.stop();
  }
  workers.clear();
});

afterAll(async () => {
  await postgres.end();
  await server.query(`DROP DATABASE ${database} WITH (FORCE)`);
  await server.end();
});

const newBackend = (options: PostgresJobBackendOptions = {}) =>
  new PostgresJobBackend(postgres, { table, ...options });

const newQueue = () => `queue-${randomUUID()}`;

const startWorker = async (
  backend: PostgresJobBackend,
  options: Parameters<PostgresJobBackend['createWorker']>[0],
) => {
  const worker = backend.createWorker(options);
  workers.add(worker);
  await worker.start();
  return worker;
};

const rows = (queue: string) =>
  postgres.all<{
    id: string;
    attempts: number;
    failed_at: Date | null;
    last_error: string | null;
    locked_by: string | null;
    run_at: Date;
  }>(`SELECT * FROM ${table} WHERE queue = $1 ORDER BY created_at`, [queue]);

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test('Postgres jobs run with their arguments, context and job id', async () => {
  const queue = newQueue();
  const backend = newBackend();
  const jobs = createJobs<string, { source: string }>({
    queues: [queue],
    backend,
  });
  const received: unknown[] = [];
  const ids: (string | undefined)[] = [];
  const task = jobs.job(async function task(args: unknown, context) {
    received.push(args, context.source);
    // oxlint-disable-next-line eslint-plugin-react-hooks/rules-of-hooks
    ids.push(useJobId());
  });

  const withArgs = await task.delay({ name: 'one', list: [1, 2] });
  await startWorker(backend, {
    queues: [queue],
    jobs: [task, null],
    jobContext: { source: 'context' },
  });
  await vi.waitFor(() => expect(received).toHaveLength(2));
  const withoutArgs = await task.delay();
  const withNull = await task.delay(null);

  await vi.waitFor(() => expect(received).toHaveLength(6));

  expect(received).toEqual([
    { name: 'one', list: [1, 2] },
    'context',
    undefined,
    'context',
    null,
    'context',
  ]);
  expect(ids).toEqual([withArgs, withoutArgs, withNull]);

  await vi.waitFor(async () => expect(await rows(queue)).toEqual([]));
});

test('Postgres backend uses its default table and a context of {}', async () => {
  const queue = newQueue();
  const backend = new PostgresJobBackend(postgres);
  const contexts: unknown[] = [];
  const jobs = createJobs({ queues: [queue], backend });
  const task = jobs.job(async function task(_args, context) {
    contexts.push(context);
  });
  await task.delay();
  await startWorker(backend, { queues: [queue], jobs: [task] });
  await vi.waitFor(() => expect(contexts).toEqual([{}]));

  expect(
    await postgres.all('SELECT * FROM express_extras_jobs WHERE queue = $1', [
      queue,
    ]),
  ).toEqual([]);
});

test('a job added in a transaction exists only after the commit', async () => {
  const queue = newQueue();
  const backend = newBackend({ idleMs: 60_000 });
  const jobs = createJobs({ queues: [queue], backend });
  const worked = vi.fn();
  const task = jobs.job(async function task(args: string) {
    worked(args);
  });
  await startWorker(backend, { queues: [queue], jobs: [task] });

  await expect(
    postgres.transaction(async () => {
      await task.delay('rolled back');

      expect(await rows(queue)).toHaveLength(1);

      throw new Error('rollback');
    }),
  ).rejects.toThrow('rollback');

  await postgres.transaction(async () => {
    await task.delay('committed');
    await sleep(50);

    // The worker does not see it before the commit.
    expect(worked).not.toHaveBeenCalled();
  });

  // The wakeup comes with the commit, long before idleMs.
  await vi.waitFor(() => expect(worked).toHaveBeenCalledWith('committed'));

  expect(worked).toHaveBeenCalledOnce();
});

test('Postgres jobs run by priority, and a scheduled job when it is due', async () => {
  const queue = newQueue();
  const backend = newBackend({ idleMs: 60_000 });
  const jobs = createJobs({ queues: [queue], backend });
  const received: string[] = [];
  const task = jobs.job(async function task(name: string) {
    received.push(name);
  });
  const high = jobs.job({ priority: 10 }, async function high() {
    received.push('high');
  });
  const later = jobs.job(
    { at: new Date(Date.now() + 300).toISOString() },
    async function later() {
      received.push('later');
    },
  );

  await task.delay('low');
  await high.delay();
  await later.delay();
  await startWorker(backend, { queues: [queue], jobs: [task, high, later] });

  await vi.waitFor(() => expect(received).toEqual(['high', 'low', 'later']), {
    timeout: 2000,
  });
});

test('Postgres jobs take priority and schedule from delay()', async () => {
  const queue = newQueue();
  const backend = newBackend({ idleMs: 60_000 });
  const jobs = createJobs({ queues: [queue], backend });
  const received: string[] = [];
  let laterStartedAt: number | undefined;
  const task = jobs.job({ priority: 5 }, async function task(name: string) {
    if (name === 'later') {
      laterStartedAt = Date.now();
    }
    received.push(name);
  });

  // The worker must skip this job even though it outranks 'low'.
  const future = new Date(Date.now() + 60_000);
  const futureId = await task.delay('future', { at: future });
  await task.delay('low', { priority: 1 });
  await task.delay('high');

  // Give 'later' the lowest priority in case it is due when the worker starts.
  const at = new Date(Date.now() + 300);
  await task.delay('later', { at, priority: 0 });
  await startWorker(backend, { queues: [queue], jobs: [task] });

  await vi.waitFor(() => expect(received).toEqual(['high', 'low', 'later']), {
    timeout: 2000,
  });

  expect(laterStartedAt).toBeGreaterThanOrEqual(at.getTime());

  await vi.waitFor(async () => {
    expect(await rows(queue)).toMatchObject([{ id: futureId, run_at: future }]);
  });
});

test('a Postgres job with a key that waits keeps its schedule', async () => {
  const queue = newQueue();
  const jobs = createJobs({ queues: [queue], backend: newBackend() });
  const remind = jobs.job(async function remind() {});
  const at = new Date('2030-01-01T12:00:00Z');

  const id = await remind.delay(undefined, { key: 'booking-1', at });
  await remind.delay(undefined, {
    key: 'booking-1',
    at: new Date('2031-01-01T12:00:00Z'),
  });

  expect(await rows(queue)).toMatchObject([{ id, run_at: at }]);
});

test('a Postgres worker takes the highest priority first, from all its queues', async () => {
  const [first, second] = [newQueue(), newQueue()];
  const backend = newBackend();
  const jobs = createJobs({ queues: [first, second], backend });
  const received: string[] = [];
  const low = jobs.job(async function low() {
    received.push('low');
  });
  const high = jobs.job({ queue: second, priority: 5 }, async function high() {
    received.push('high');
  });
  await low.delay();
  await high.delay();
  await startWorker(backend, { queues: [first, second], jobs: [low, high] });
  await vi.waitFor(() => expect(received).toEqual(['high', 'low']));
});

test('a Postgres worker takes the job that was due first, with the same priority', async () => {
  const queue = newQueue();
  const backend = newBackend();
  const jobs = createJobs({ queues: [queue], backend });
  const received: string[] = [];
  const task = jobs.job(async function task(name: string) {
    received.push(name);
  });
  const secondsAgo = (seconds: number) =>
    new Date(Date.now() - seconds * 1000).toISOString();
  await task.delay('second', { at: secondsAgo(20) });
  await task.delay('third', { at: secondsAgo(10) });
  await task.delay('first', { at: secondsAgo(30) });

  await startWorker(backend, { queues: [queue], jobs: [task] });

  await vi.waitFor(() =>
    expect(received).toEqual(['first', 'second', 'third']),
  );
});

interface PlanNode {
  'Relation Name'?: string;
  'Actual Rows': number;
  'Actual Loops': number;
  'Rows Removed by Filter'?: number;
  Plans?: PlanNode[];
}

/** How many rows a plan read from tables, also those a filter removed. */
const rowsRead = (node: PlanNode): number => {
  const own = node['Relation Name']
    ? (node['Actual Rows'] + (node['Rows Removed by Filter'] ?? 0)) *
      node['Actual Loops']
    : 0;
  return (node.Plans ?? []).reduce((sum, plan) => sum + rowsRead(plan), own);
};

test('a Postgres claim does not read all jobs that are due at the same time', async () => {
  const queue = newQueue();
  const query = vi.spyOn(postgres, 'query');
  onTestFinished(() => query.mockRestore());
  const findClaim = () =>
    query.mock.calls.find(([sql]) => String(sql).includes('SKIP LOCKED'));

  // The claim of a worker without jobs, to run again by hand.
  const worker = await startWorker(newBackend(), { queues: [queue], jobs: [] });
  await vi.waitFor(() => expect(findClaim()).toBeDefined());
  await worker.stop();
  const [claim, values] = findClaim()!;

  // One statement, so all get the same run_at, like in one transaction.
  await postgres.query(
    `INSERT INTO ${table} (id, queue, job_name)
    SELECT gen_random_uuid(), $1, 'task' FROM generate_series(1, 2000)`,
    [queue],
  );
  onTestFinished(async () => {
    await postgres.query(`DELETE FROM ${table} WHERE queue = $1`, [queue]);
  });
  await postgres.query(`ANALYZE ${table}`);

  const explained = await postgres.get<{ 'QUERY PLAN': [{ Plan: PlanNode }] }>(
    `EXPLAIN (ANALYZE, FORMAT JSON) ${String(claim)}`,
    values,
  );

  // It took one job.
  expect(
    (await rows(queue)).filter((row) => row.locked_by !== null),
  ).toHaveLength(1);
  expect(rowsRead(explained['QUERY PLAN'][0].Plan)).toBeLessThan(20);
});

test('a Postgres claim skips a locked job and takes the next due one', async () => {
  const queue = newQueue();
  const backend = newBackend({ idleMs: 60_000 });
  jobsOutOfModel(backend, 'locks a job row in a transaction');
  const jobs = createJobs({ queues: [queue], backend });
  const ran: string[] = [];
  const task = jobs.job(async function task(name: string) {
    ran.push(name);
  });

  const first = await task.delay('first', { priority: 10 });
  await task.delay('second', { priority: 5 });

  let releaseLock!: () => void;
  const locked = new Promise<void>((resolve) => {
    releaseLock = resolve;
  });
  let lockAcquired!: () => void;
  const acquired = new Promise<void>((resolve) => {
    lockAcquired = resolve;
  });
  const holder = postgres.transaction(async () => {
    await postgres.query(`SELECT id FROM ${table} WHERE id = $1 FOR UPDATE`, [
      first,
    ]);
    lockAcquired();
    await locked;
  });
  onTestFinished(async () => {
    releaseLock();
    await holder;
  });
  await acquired;

  await startWorker(backend, { queues: [queue], jobs: [task] });

  await vi.waitFor(() => expect(ran).toEqual(['second']));

  releaseLock();
  await holder;

  await vi.waitFor(() => expect(ran).toEqual(['second', 'first']));
});

test('Postgres backend rejects a bad schedule, priority or retry count', async () => {
  const backend = newBackend();
  const job = { jid: randomUUID(), jobName: 'task', args: {}, queue: 'q' };

  await expect(backend.enqueue({ ...job, at: 'not a date' })).rejects.toThrow(
    'Invalid job schedule',
  );
  await expect(
    backend.enqueue({ ...job, priority: Number.NaN }),
  ).rejects.toThrow('Invalid job priority');
  await expect(backend.enqueue({ ...job, retry: -1 })).rejects.toThrow(
    'Invalid job retry count',
  );
  await expect(backend.enqueue({ ...job, retry: 1.5 })).rejects.toThrow(
    'Invalid job retry count',
  );
});

test.each([
  [{ leaseMs: 0 }, 'leaseMs must be a positive finite number'],
  [{ idleMs: Number.NaN }, 'idleMs must be a positive finite number'],
  [{ concurrency: 0 }, 'concurrency must be a positive integer'],
  [{ concurrency: 1.5 }, 'concurrency must be a positive integer'],
])('Postgres backend rejects %o', (options, message) => {
  expect(() => new PostgresJobBackend(postgres, options)).toThrow(message);
});

test('a failed Postgres job runs again later, and is kept when out of retries', async () => {
  const queue = newQueue();
  const backend = newBackend();
  const jobs = createJobs({ queues: [queue], backend });
  let runs = 0;
  const task = jobs.job({ retry: 1 }, async function task() {
    runs++;
    throw new Error(`failure ${runs}`);
  });
  await task.delay();
  await startWorker(backend, { queues: [queue], jobs: [task] });

  const retry = await vi.waitFor(async () => {
    const [row] = await rows(queue);

    expect(row.attempts).toBe(1);
    expect(row.locked_by).toBeNull();

    return row;
  });

  expect(retry.failed_at).toBeNull();
  expect(retry.last_error).toContain('failure 1');
  // The first retry waits a second.
  expect(retry.run_at.getTime()).toBeGreaterThan(Date.now() + 200);

  await vi.waitFor(
    async () => expect((await rows(queue))[0].failed_at).not.toBeNull(),
    { timeout: 3000 },
  );
  const [failed] = await rows(queue);

  expect(failed.attempts).toBe(2);
  expect(failed.last_error).toContain('failure 2');
  expect(runs).toBe(2);

  expect(
    await backend.deleteFailedJobs({ before: new Date(Date.now() - 60_000) }),
  ).toBe(0);
  expect(await backend.deleteFailedJobs()).toBeGreaterThanOrEqual(1);
  expect(await rows(queue)).toEqual([]);
});

test('Postgres skips automatic retries for PermanentJobError', async () => {
  await checkPermanentJobError(newBackend());
});

test('an unknown Postgres job fails at once, also for what is not an Error', async () => {
  const queue = newQueue();
  const backend = newBackend();
  const jobs = createJobs({ queues: [queue], backend });
  const unknown = jobs.job(async function unknown() {});
  const throwsText = jobs.job({ retry: 0 }, async function throwsText() {
    // oxlint-disable-next-line no-throw-literal
    throw 'just text';
  });
  const noStack = jobs.job({ retry: 0 }, async function noStack() {
    throw Object.assign(new Error('no stack'), { stack: undefined });
  });
  const noText = jobs.job({ retry: 0 }, async function noText() {
    // String() throws for it
    throw Object.create(null);
  });
  const oddStack = jobs.job({ retry: 0 }, async function oddStack() {
    throw Object.assign(new Error('odd stack'), { stack: 42 });
  });
  await unknown.delay();
  await throwsText.delay();
  await noStack.delay();
  await noText.delay();
  await oddStack.delay();
  await startWorker(backend, {
    queues: [queue],
    jobs: [throwsText, noStack, noText, oddStack],
  });

  await vi.waitFor(async () => {
    const all = await rows(queue);

    expect(all.map((row) => row.failed_at !== null)).toEqual([
      true,
      true,
      true,
      true,
      true,
    ]);
  });

  expect((await rows(queue)).map((row) => row.last_error)).toEqual([
    expect.stringContaining('Unknown job: unknown'),
    'just text',
    'Error: no stack',
    '[object Object]',
    'Error: odd stack',
  ]);
});

test('Postgres jobs record metrics for adds, runs and lag', async () => {
  const increment = vi.spyOn(metrics, 'increment');
  const distribution = vi.spyOn(metrics, 'distribution');
  const queue = newQueue();
  const backend = newBackend();
  const jobs = createJobs({ queues: [queue], backend });
  let runs = 0;
  const flaky = jobs.job(
    { retry: 1, at: new Date(Date.now() - 60_000) },
    async function flaky() {
      runs++;
      if (runs === 1) {
        throw new Error('try again');
      }
    },
  );
  const broken = jobs.job({ retry: 0 }, async function broken() {
    throw new Error('broken');
  });
  const unknown = jobs.job(async function unknown() {});
  await flaky.delay();
  await broken.delay();
  await unknown.delay();

  expect(increment.mock.calls).toEqual([
    ['jobs_enqueued_total', 1, { job: 'flaky', queue }],
    ['jobs_enqueued_total', 1, { job: 'broken', queue }],
    ['jobs_enqueued_total', 1, { job: 'unknown', queue }],
  ]);

  await startWorker(backend, { queues: [queue], jobs: [flaky, broken] });
  const runsOf = (name: string) =>
    distribution.mock.calls
      .filter(([metric, , attributes]) => {
        return metric === 'job_duration_seconds' && attributes?.job === name;
      })
      .map(([, , attributes]) => attributes?.outcome);
  await vi.waitFor(() => expect(runsOf('flaky')).toHaveLength(2), {
    timeout: 3000,
  });

  expect(runsOf('flaky')).toEqual(['retried', 'succeeded']);
  expect(runsOf('broken')).toEqual(['failed']);
  expect(runsOf('unknown')).toEqual(['failed']);

  for (const [metric, value, attributes] of distribution.mock.calls) {
    expect(value).toBeGreaterThanOrEqual(0);
    expect(attributes?.queue).toBe(queue);
    expect(metric).toMatch(/^job_(duration|lag)_seconds$/);
  }

  const lags = distribution.mock.calls
    .filter(([metric]) => metric === 'job_lag_seconds')
    .map(([, value, attributes]) => [attributes?.job, value]);

  // Due a minute ago, then again a second after the failure.
  expect(lags).toEqual(
    expect.arrayContaining([
      ['flaky', expect.closeTo(60, -1)],
      ['broken', expect.closeTo(0, -1)],
      ['unknown', expect.closeTo(0, -1)],
      ['flaky', expect.closeTo(0, -1)],
    ]),
  );
  expect(lags).toHaveLength(4);
});

test('a Postgres worker runs up to `concurrency` jobs at the same time', async () => {
  const queue = newQueue();
  const backend = newBackend({ concurrency: 3 });
  const jobs = createJobs({ queues: [queue], backend });
  let running = 0;
  let most = 0;
  const done = Promise.withResolvers<void>();
  let finished = 0;
  const task = jobs.job(async function task() {
    running++;
    most = Math.max(most, running);
    await sleep(100);
    running--;
    if (++finished === 5) {
      done.resolve();
    }
  });

  for (let i = 0; i < 5; i++) {
    await task.delay();
  }
  await startWorker(backend, { queues: [queue], jobs: [task] });
  await done.promise;

  expect(most).toBe(3);
});

test('an idle Postgres worker does not poll', async () => {
  const queue = newQueue();
  const backend = newBackend({ idleMs: 60_000 });
  const jobs = createJobs({ queues: [queue], backend });
  const worked = vi.fn();
  const task = jobs.job(async function task() {
    worked();
  });
  const query = vi.spyOn(postgres, 'query');
  await startWorker(backend, { queues: [queue], jobs: [task] });
  await sleep(300);
  const queries = query.mock.calls.length;

  // A look when it starts, and one when it starts to listen.
  expect(queries).toBeLessThanOrEqual(4);

  await sleep(300);

  expect(query.mock.calls.length).toBe(queries);

  await task.delay();
  await vi.waitFor(() => expect(worked).toHaveBeenCalledOnce());
});

test('a Postgres worker takes a job whose lease ended', async () => {
  const queue = newQueue();
  const backend = newBackend();
  const jobs = createJobs({ queues: [queue], backend });
  const worked = vi.fn();
  const task = jobs.job(async function task() {
    worked();
  });
  await task.delay();
  // As if a worker took it and then died.
  jobsOutOfModel(backend, 'a job locked by hand');
  await postgres.query(
    `UPDATE ${table} SET locked_by = $2, locked_until = now() + interval '1 second' WHERE queue = $1`,
    [queue, randomUUID()],
  );
  await startWorker(backend, { queues: [queue], jobs: [task] });
  await sleep(100);

  expect(worked).not.toHaveBeenCalled();

  await vi.waitFor(() => expect(worked).toHaveBeenCalledOnce(), {
    timeout: 3000,
  });
});

test('another Postgres worker takes a job when its lease ends, not before', async () => {
  const queue = newQueue();
  const backend = newBackend({ leaseMs: 300 });
  const jobs = createJobs({ queues: [queue], backend });
  vi.spyOn(getLogger('postgres-jobs'), 'error').mockImplementation(() => {});
  const started: number[] = [];
  const release = Promise.withResolvers<void>();
  onTestFinished(() => release.resolve());
  const task = jobs.job(async function task() {
    started.push(Date.now());
    await release.promise;
  });
  // The heartbeats fail, as if the first worker stalled
  const query = postgres.query.bind(postgres);
  const stalled = vi
    .spyOn(postgres, 'query')
    .mockImplementation((text, values) =>
      String(text).includes('SET locked_until')
        ? Promise.reject(new Error('stalled'))
        : query(text, values),
    );
  await task.delay();
  // The lease starts after this, so it ends 300 ms after it at the earliest
  const before = Date.now();
  await startWorker(backend, { queues: [queue], jobs: [task] });
  await vi.waitFor(() => expect(started).toHaveLength(1));
  await startWorker(backend, { queues: [queue], jobs: [task] });

  // The lease is 300 ms, so give it time under load
  await vi.waitFor(() => expect(started).toHaveLength(2), { timeout: 5000 });
  stalled.mockRestore();

  expect(started[1] - before).toBeGreaterThanOrEqual(300);

  release.resolve();
});

test('a Postgres worker renews its lease, and logs when it lost it', async () => {
  const queue = newQueue();
  const backend = newBackend({ leaseMs: 300 });
  const jobs = createJobs({ queues: [queue], backend });
  const logWarn = vi.spyOn(getLogger('postgres-jobs'), 'warn');
  const logError = vi.spyOn(getLogger('postgres-jobs'), 'error');
  const runs = vi.fn();
  const release = Promise.withResolvers<void>();
  onTestFinished(() => release.resolve());
  const task = jobs.job(async function task() {
    runs();
    await release.promise;
  });
  await task.delay();
  await startWorker(backend, { queues: [queue], jobs: [task] });
  await vi.waitFor(() => expect(runs).toHaveBeenCalledOnce());
  const lease = async () =>
    (
      await postgres.get<{ locked_until: Date }>(
        `SELECT locked_until FROM ${table} WHERE queue = $1`,
        [queue],
      )
    ).locked_until.getTime();

  const first = await lease();
  await vi.waitFor(async () => expect(await lease()).toBeGreaterThan(first));

  const query = vi.spyOn(postgres, 'query');
  query.mockRejectedValueOnce(new Error('renew failed'));
  await vi.waitFor(() =>
    expect(logError).toHaveBeenCalledWith(new Error('renew failed')),
  );
  query.mockRestore();

  jobsOutOfModel(backend, 'a job locked by hand');
  await postgres.query(`UPDATE ${table} SET locked_by = $2 WHERE queue = $1`, [
    queue,
    randomUUID(),
  ]);
  await vi.waitFor(() =>
    expect(logWarn).toHaveBeenCalledWith(
      'job lost its reservation, it can run twice',
      expect.objectContaining({ jobName: 'task' }),
    ),
  );
  release.resolve();
});

test('a Postgres worker logs a job it could not finish and goes on', async () => {
  const queue = newQueue();
  const backend = newBackend();
  const jobs = createJobs({ queues: [queue], backend });
  const logError = vi.spyOn(getLogger('postgres-jobs'), 'error');
  const query = vi.spyOn(postgres, 'query');
  const names: string[] = [];
  const task = jobs.job(async function task(name: string) {
    names.push(name);
    if (name === 'first') {
      query.mockRejectedValueOnce(new Error('finish failed'));
    }
  });
  await task.delay('first');
  await startWorker(backend, { queues: [queue], jobs: [task] });
  await vi.waitFor(() =>
    expect(logError).toHaveBeenCalledWith(
      new Error('finish failed'),
      'Postgres did not save that the job ended, it can run again',
      expect.objectContaining({ jobName: 'task' }),
    ),
  );
  await task.delay('second');
  await vi.waitFor(() => expect(names).toContain('second'));
});

test('a Postgres worker logs a failed claim and tries again', async () => {
  const queue = newQueue();
  const backend = newBackend();
  const jobs = createJobs({ queues: [queue], backend });
  const logError = vi.spyOn(getLogger('postgres-jobs'), 'error');
  const worked = vi.fn();
  const task = jobs.job(async function task() {
    worked();
  });
  await task.delay();
  vi.spyOn(postgres, 'query').mockRejectedValueOnce(new Error('claim failed'));
  await startWorker(backend, { queues: [queue], jobs: [task] });
  await vi.waitFor(() => expect(worked).toHaveBeenCalledOnce(), {
    timeout: 3000,
  });

  expect(logError).toHaveBeenCalledWith(
    new Error('claim failed'),
    'postgres job worker error',
  );
});

test('a Postgres worker polls while it can not listen, and listens again later', async () => {
  const queue = newQueue();
  const backend = newBackend({ idleMs: 50 });
  const jobs = createJobs({ queues: [queue], backend });
  const logError = vi.spyOn(getLogger('postgres-jobs'), 'error');
  const worked = vi.fn();
  const task = jobs.job(async function task() {
    worked();
  });
  const connectClient = postgres.connectClient.bind(postgres);
  const connect = vi
    .spyOn(postgres, 'connectClient')
    .mockRejectedValueOnce(new Error('can not connect'))
    .mockRejectedValueOnce(new Error('can not connect'))
    .mockImplementation(connectClient);
  await startWorker(backend, { queues: [queue], jobs: [task] });
  await task.delay();
  await vi.waitFor(() => expect(worked).toHaveBeenCalledOnce(), {
    timeout: 3000,
  });

  expect(logError).toHaveBeenCalledWith(
    new Error('can not connect'),
    'postgres job worker polls, listens again later',
  );

  // 50 ms, then 100 ms later, it listens.
  await vi.waitFor(() => expect(connect).toHaveBeenCalledTimes(3));
  const client = await connect.mock.results[2]!.value;

  // The listen connection fails, and the worker listens again.
  client.emit('error', new Error('connection lost'));
  await vi.waitFor(() => expect(connect).toHaveBeenCalledTimes(4));
  await task.delay();
  await vi.waitFor(() => expect(worked).toHaveBeenCalledTimes(2));
});

test('an idle Postgres worker polls at once when it can not listen any more', async () => {
  const queue = newQueue();
  const backend = newBackend({ idleMs: 60_000 });
  const jobs = createJobs({ queues: [queue], backend });
  const worked = vi.fn();
  const task = jobs.job(async function task() {
    worked();
  });
  const connect = vi.spyOn(postgres, 'connectClient');
  await startWorker(backend, { queues: [queue], jobs: [task] });
  await vi.waitFor(() => expect(connect).toHaveBeenCalledOnce());
  const client = await connect.mock.results[0]!.value;
  // It listens, and waits for a wakeup, up to idleMs.
  await sleep(300);

  client.emit('error', new Error('connection lost'));
  // The NOTIFY is not heard any more, so it finds the job when it polls.
  await task.delay();
  await vi.waitFor(() => expect(worked).toHaveBeenCalledOnce(), {
    timeout: 3000,
  });
});

test('a Postgres worker can stop before it listens, and start again', async () => {
  const queue = newQueue();
  const backend = newBackend();
  const jobs = createJobs({ queues: [queue], backend });
  const worked = vi.fn();
  const task = jobs.job(async function task() {
    worked();
  });
  const connect = vi.spyOn(postgres, 'connectClient');
  const worker = await startWorker(backend, { queues: [queue], jobs: [task] });
  // Stops while it connects, and before LISTEN.
  await worker.stop();
  await vi.waitFor(() => expect(connect).toHaveBeenCalledOnce());
  const first = await connect.mock.results[0]!.value;
  await vi.waitFor(() => expect(first.listenerCount('notification')).toBe(0));

  await worker.start();
  await worker.start();
  await task.delay();
  await vi.waitFor(() => expect(worked).toHaveBeenCalledOnce());
});

test('a Postgres worker can stop while it starts to listen', async () => {
  const queue = newQueue();
  const backend = newBackend();
  const logError = vi.spyOn(getLogger('postgres-jobs'), 'error');
  const connectClient = postgres.connectClient.bind(postgres);
  const listenStarted = Promise.withResolvers<void>();
  vi.spyOn(postgres, 'connectClient').mockImplementationOnce(
    async (options) => {
      const client = await connectClient(options);
      const query = client.query.bind(client) as (text: string) => Promise<any>;
      vi.spyOn(client, 'query').mockImplementationOnce((async (
        text: string,
      ) => {
        listenStarted.resolve();
        await sleep(50);
        return query(text);
      }) as any);
      return client;
    },
  );
  const worker = await startWorker(backend, { queues: [queue], jobs: [] });
  await listenStarted.promise;
  await worker.stop();
  await sleep(100);

  expect(logError).not.toHaveBeenCalledWith(
    expect.anything(),
    'postgres job worker polls, listens again later',
  );
});

test('stop() lets running Postgres jobs finish, and start() waits for that', async () => {
  const queue = newQueue();
  const backend = newBackend();
  const jobs = createJobs({ queues: [queue], backend });
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  onTestFinished(() => release.resolve());
  const finished = vi.fn();
  const task = jobs.job(async function task() {
    started.resolve();
    await release.promise;
    finished();
  });
  await task.delay();
  const worker = createJobWorker({
    backend,
    queues: [queue],
    jobs: [task],
  });
  workers.add(worker);
  await worker.start();
  await started.promise;

  const stopped = worker.stop();
  const restarted = worker.start();
  await sleep(50);

  expect(finished).not.toHaveBeenCalled();

  release.resolve();
  await stopped;

  expect(finished).toHaveBeenCalledOnce();

  await restarted;

  expect(await rows(queue)).toEqual([]);
});

test('postgresJobsTableSql() escapes the table name', () => {
  expect(postgresJobsTableSql({ table: 'my "jobs"' })).toContain(
    'create table "my ""jobs""" (',
  );
});

test('postgresJobsMigrationSql() makes the table, and drops it on rollback', async () => {
  const migration = postgresJobsMigrationSql({ table: 'migrated_jobs' });
  const [up, down] = migration.split('-- ROLLBACK --');

  expect(up).toContain(postgresJobsTableSql({ table: 'migrated_jobs' }));

  await postgres.query(up);

  expect(
    await postgresJobsTableDiff(postgres, { table: 'migrated_jobs' }),
  ).toEqual([]);

  await postgres.query(down);

  expect(
    await postgresJobsTableDiff(postgres, { table: 'migrated_jobs' }),
  ).toEqual(['table migrated_jobs is missing']);
});

test('postgresJobsTableDiff() finds what differs from postgresJobsTableSql()', async () => {
  expect(await postgresJobsTableDiff(postgres)).toEqual([]);
  expect(await postgresJobsTableDiff(postgres, { table })).toEqual([]);

  await postgres.query(postgresJobsTableSql({ table: 'old_jobs' }));
  await postgres.query(`
    DROP INDEX old_jobs_waiting;
    ALTER TABLE old_jobs ALTER COLUMN priority TYPE integer;
    ALTER TABLE old_jobs ADD COLUMN note text;
    ALTER TABLE old_jobs ADD CONSTRAINT positive CHECK (attempts >= 0);
  `);

  expect(await postgresJobsTableDiff(postgres, { table: 'old_jobs' })).toEqual([
    'column priority is integer not null default 0, should be double precision not null default 0',
    'index old_jobs_waiting is missing: CREATE INDEX old_jobs_waiting ON old_jobs USING btree (queue, run_at) WHERE ((failed_at IS NULL) AND (locked_by IS NULL))',
    'column note is extra: text',
    'constraint positive is extra: CHECK ((attempts >= 0))',
  ]);
  // The check leaves nothing behind.
  expect(
    await postgres.all(
      "SELECT nspname FROM pg_namespace WHERE nspname LIKE 'jobs_check_%'",
    ),
  ).toEqual([]);
});

test('postgresJobsTableDiff() checks the table the backend finds, also with odd names', async () => {
  await postgres.query(postgresJobsTableSql({ table: 'my "odd" jobs' }));

  expect(
    await postgresJobsTableDiff(postgres, { table: 'my "odd" jobs' }),
  ).toEqual([]);

  // The first schema on the search path is not the one with the table.
  await expect(
    postgres.transaction(async () => {
      await postgres.query('CREATE SCHEMA empty_schema');
      await postgres.query('SET LOCAL search_path TO empty_schema, public');

      expect(await postgresJobsTableDiff(postgres, { table })).toEqual([]);

      throw new Error('roll back');
    }),
  ).rejects.toThrow('roll back');
});

test('postgresJobsTableDiff() passes on database errors', async () => {
  vi.spyOn(postgres, 'query').mockRejectedValueOnce(
    new Error('permission denied for database'),
  );

  await expect(postgresJobsTableDiff(postgres)).rejects.toThrow(
    'permission denied for database',
  );
});

test('a Postgres job with a key is added once while it waits or runs', async () => {
  const increment = vi.spyOn(metrics, 'increment');
  const queue = newQueue();
  const backend = newBackend();
  const jobs = createJobs({ queues: [queue], backend });
  const received: unknown[] = [];
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  const task = jobs.job(async function task(args: { n: number }) {
    received.push(args);
    if (args.n === 1) {
      await released;
    }
  });
  const other = jobs.job(async function other() {});

  // At the same time: one waits for the other, then adds nothing.
  expect(
    await Promise.all([
      task.delay({ n: 1 }, { key: 'k' }),
      task.delay({ n: 1 }, { key: 'k' }),
    ]),
  ).toEqual(['task:k', 'task:k']);
  // The key is for one job name.
  expect(await other.delay(undefined, { key: 'k' })).toBe('other:k');
  // Only the jobs that were added are counted.
  expect(
    increment.mock.calls.filter(([name]) => name === 'jobs_enqueued_total'),
  ).toHaveLength(2);
  expect((await rows(queue)).map((row) => row.id)).toEqual([
    'task:k',
    'other:k',
  ]);

  await startWorker(backend, { queues: [queue], jobs: [task, other] });
  await vi.waitFor(() => expect(received).toEqual([{ n: 1 }]));
  await postgres.transaction(async () => {
    expect(await task.delay({ n: 2 }, { key: 'k' })).toBe('task:k');

    // The transaction does not lock the job, so the worker can end it.
    release();
    await vi.waitFor(async () => expect(await rows(queue)).toEqual([]));
  });

  // Done jobs do not hold their key.
  await task.delay({ n: 3 }, { key: 'k' });
  await vi.waitFor(() => expect(received).toEqual([{ n: 1 }, { n: 3 }]));
  await vi.waitFor(async () => expect(await rows(queue)).toEqual([]));
});

test('a Postgres job with a key holds it while it waits to retry, not when it failed', async () => {
  const queue = newQueue();
  const backend = newBackend();
  const jobs = createJobs({ queues: [queue], backend });
  let runs = 0;
  const task = jobs.job({ retry: 1 }, async function task() {
    runs++;
    if (runs <= 2) {
      throw new Error(`failure ${runs}`);
    }
  });
  await task.delay(undefined, { key: 'k' });
  await startWorker(backend, { queues: [queue], jobs: [task] });

  await vi.waitFor(async () => expect((await rows(queue))[0].attempts).toBe(1));
  await task.delay(undefined, { key: 'k' });

  expect(await rows(queue)).toEqual([
    expect.objectContaining({ id: 'task:k', attempts: 1, failed_at: null }),
  ]);

  await vi.waitFor(
    async () => expect((await rows(queue))[0].failed_at).not.toBeNull(),
    { timeout: 3000 },
  );
  // The failed job is replaced by a new one.
  await task.delay(undefined, { key: 'k' });
  await vi.waitFor(() => expect(runs).toBe(3));
  await vi.waitFor(async () => expect(await rows(queue)).toEqual([]));
});

test('a Postgres job takes the longest key, with characters of many bytes', async () => {
  const queue = newQueue();
  const jobs = createJobs({ queues: [queue], backend: newBackend() });
  const task = jobs.job(async function task() {});
  // 1000 bytes in 250 characters.
  const key = '😀'.repeat(250);

  expect(await task.delay(undefined, { key })).toBe(`task:${key}`);
  expect((await rows(queue)).map((row) => row.id)).toEqual([`task:${key}`]);
});

test('failed Postgres jobs can be listed, retried once and run again', async () => {
  const queue = newQueue();
  const other = newQueue();
  // Long, so the retried jobs run only when the workers hear about them.
  const backend = newBackend({ idleMs: 60_000 });
  const jobs = createJobs({ queues: [queue, other], backend });
  let broken = true;
  const ran: unknown[] = [];
  const send = jobs.job({ retry: 0 }, async function send(args: unknown) {
    ran.push(args);
    if (broken) {
      throw new Error('broken');
    }
  });
  const report = jobs.job({ retry: 0, queue: other }, async function report() {
    ran.push('report');
    if (broken) {
      throw new Error('report broken');
    }
  });
  const first = await send.delay({ to: 'a' });
  const second = await send.delay();
  const third = await report.delay();
  await startWorker(backend, { queues: [queue, other], jobs: [send, report] });
  await vi.waitFor(async () =>
    expect((await rows(queue)).concat(await rows(other))).toEqual([
      expect.objectContaining({ id: first, failed_at: expect.any(Date) }),
      expect.objectContaining({ id: second, failed_at: expect.any(Date) }),
      expect.objectContaining({ id: third, failed_at: expect.any(Date) }),
    ]),
  );

  const failed = await backend.listFailedJobs({ queue });

  expect(failed).toEqual([
    {
      id: second,
      jobName: 'send',
      queue,
      args: undefined,
      attempts: 1,
      failedAt: expect.any(Date),
      lastError: expect.stringMatching(/^Error: broken\n/),
    },
    {
      id: first,
      jobName: 'send',
      queue,
      args: { to: 'a' },
      attempts: 1,
      failedAt: expect.any(Date),
      lastError: expect.stringMatching(/^Error: broken\n/),
    },
  ]);
  expect(failed[0].failedAt.getTime()).toBeGreaterThan(
    failed[1].failedAt.getTime(),
  );
  expect(await backend.listFailedJobs({ queue, limit: 1 })).toEqual([
    expect.objectContaining({ id: second }),
  ]);
  // Other tests leave failed jobs in the table too.
  expect(await backend.listFailedJobs()).toContainEqual(
    expect.objectContaining({ id: third, lastError: expect.any(String) }),
  );

  for (const limit of [0, 1.5, Number.NaN]) {
    await expect(backend.listFailedJobs({ limit })).rejects.toThrow(
      'limit must be a positive integer',
    );
  }

  broken = false;

  expect(await backend.retryFailedJob('missing')).toBe(false);

  // Retried at the same time, it runs once.
  const retried = await Promise.all([
    backend.retryFailedJob(first),
    backend.retryFailedJob(first),
  ]);

  expect(retried.filter(Boolean)).toEqual([true]);

  await vi.waitFor(() =>
    expect(ran).toEqual([{ to: 'a' }, undefined, 'report', { to: 'a' }]),
  );

  expect(await backend.retryFailedJobs({ queue, jobName: 'report' })).toBe(0);
  expect(
    await backend.retryFailedJobs({ jobName: 'report', queue: other }),
  ).toBe(1);
  expect(await backend.retryFailedJobs({ queue })).toBe(1);

  await vi.waitFor(async () =>
    expect((await rows(queue)).concat(await rows(other))).toEqual([]),
  );

  expect(ran).toHaveLength(6);
  expect(ran.slice(4)).toEqual(expect.arrayContaining(['report', undefined]));
  expect(await backend.retryFailedJob(first)).toBe(false);
});

test('a retried Postgres job gets all its retries again', async () => {
  const queue = newQueue();
  const backend = newBackend();
  const jobs = createJobs({ queues: [queue], backend });
  const task = jobs.job({ retry: 0 }, async function task() {});
  await task.delay();
  jobsOutOfModel(backend, 'a job failed by hand');
  await postgres.query(
    `UPDATE ${table} SET failed_at = now(), attempts = 7, run_at = now() + interval '1 day', last_error = 'old' WHERE queue = $1`,
    [queue],
  );

  expect(await backend.retryFailedJobs({ queue })).toBe(1);
  expect(await rows(queue)).toEqual([
    expect.objectContaining({
      attempts: 0,
      failed_at: null,
      last_error: 'old',
      locked_by: null,
    }),
  ]);
  expect((await rows(queue))[0].run_at.getTime()).toBeLessThanOrEqual(
    Date.now() + 1000,
  );

  // The default table has no failed jobs.
  const defaults = new PostgresJobBackend(postgres);

  expect(await defaults.listFailedJobs()).toEqual([]);
  expect(await defaults.retryFailedJobs()).toBe(0);
});

test('a Postgres retry that can not wake the workers changes nothing', async () => {
  const queue = newQueue();
  const backend = newBackend();
  const jobs = createJobs({ queues: [queue], backend });
  const task = jobs.job(async function task() {});
  const id = await task.delay();
  jobsOutOfModel(backend, 'a job failed by hand');
  await postgres.query(
    `UPDATE ${table} SET failed_at = now() WHERE queue = $1`,
    [queue],
  );
  const query = postgres.query.bind(postgres);
  const spy = vi
    .spyOn(postgres, 'query')
    .mockImplementation((text, ...rest) =>
      String(text).includes('pg_notify')
        ? Promise.reject(new Error('notify failed'))
        : query(text, ...rest),
    );
  try {
    await expect(backend.retryFailedJob(id)).rejects.toThrow('notify failed');
  } finally {
    spy.mockRestore();
  }

  expect((await rows(queue))[0].failed_at).not.toBeNull();
});

test('a retried Postgres job with a key holds the key, and a replaced one is gone', async () => {
  const queue = newQueue();
  const backend = newBackend();
  const jobs = createJobs({ queues: [queue], backend });
  const task = jobs.job({ retry: 0 }, async function task() {
    throw new Error('broken');
  });
  await task.delay(undefined, { key: 'k' });
  const worker = await startWorker(backend, { queues: [queue], jobs: [task] });
  await vi.waitFor(async () =>
    expect((await rows(queue))[0].failed_at).not.toBeNull(),
  );
  await worker.stop();

  expect(await backend.retryFailedJob('task:k')).toBe(true);

  await task.delay(undefined, { key: 'k' });

  expect(await rows(queue)).toEqual([
    expect.objectContaining({ id: 'task:k', failed_at: null }),
  ]);

  // A new job replaces a failed one, so there is nothing to retry.
  jobsOutOfModel(backend, 'a job failed by hand');
  await postgres.query(
    `UPDATE ${table} SET failed_at = now() WHERE queue = $1`,
    [queue],
  );
  await task.delay(undefined, { key: 'k' });

  expect(await backend.retryFailedJob('task:k')).toBe(false);
  expect(await rows(queue)).toEqual([
    expect.objectContaining({ id: 'task:k', failed_at: null, attempts: 0 }),
  ]);
});

// The steps, for the trace check in specs/jobs
test.skipIf(process.env.JOBS_TRACE_DIR)(
  'a Postgres backend publishes no steps without a subscriber',
  async () => {
    const publish = vi.spyOn(postgresJobsTraceChannel, 'publish');
    const jobs = createJobs({ queues: [newQueue()], backend: newBackend() });
    await jobs.job(async function task() {}).delay();

    expect(publish).not.toHaveBeenCalled();
  },
);

/** The steps of `backend` from now on, until the test ends. */
const collectSteps = (backend: PostgresJobBackend) => {
  const events: PostgresJobsTraceEvent[] = [];
  const collect = (message: unknown) => {
    if ((message as PostgresJobsTraceEvent).source === backend) {
      events.push(message as PostgresJobsTraceEvent);
    }
  };
  diagnosticsChannel.subscribe(postgresJobsTraceChannel.name, collect);
  onTestFinished(() => {
    diagnosticsChannel.unsubscribe(postgresJobsTraceChannel.name, collect);
  });
  return events;
};

test('a Postgres backend publishes its steps, with its workers before each', async () => {
  const queue = newQueue();
  const backend = newBackend();
  const steps = collectSteps(backend);
  const jobs = createJobs({ queues: [queue], backend });
  const task = jobs.job(async function task() {});
  const id = await task.delay();
  const worker = await startWorker(backend, { queues: [queue], jobs: [task] });
  await vi.waitFor(async () => expect(await rows(queue)).toEqual([]));
  await worker.stop();

  // LISTEN starts with the first claim, so its steps can come before
  // `claimed`. Leave them out here.
  const listenSteps = ['listenUp', 'listenFails', 'deliver'];

  expect(
    steps.filter(({ step }) => !listenSteps.includes(step)).slice(0, 4),
  ).toEqual([
    expect.objectContaining({ step: 'enqueue', job: id, added: true }),
    expect.objectContaining({ step: 'start', worker: 0, queues: [queue] }),
    expect.objectContaining({
      step: 'claimStart',
      state: {
        workers: [
          {
            worker: 0,
            running: true,
            phase: 'loop',
            timer: 'none',
            jobsChanged: false,
            listening: false,
            inFlight: 0,
          },
        ],
      },
    }),
    expect.objectContaining({
      step: 'claimed',
      jobs: [
        {
          run: 0,
          job: id,
          attempts: 0,
          registered: true,
          claimedAt: expect.any(Number),
          leaseEnds: expect.any(Number),
        },
      ],
    }),
  ]);
  expect(steps).toContainEqual(
    expect.objectContaining({ step: 'finish', run: 0, applied: true }),
  );
  // A claim that runs can still return after it
  expect(steps).toContainEqual(
    expect.objectContaining({ step: 'stop', worker: 0 }),
  );
});

test('a Postgres backend publishes a job added in a transaction when it commits', async () => {
  const backend = newBackend();
  const steps = collectSteps(backend);
  const jobs = createJobs({ queues: [newQueue()], backend });
  const task = jobs.job(async function task() {});

  const id = await postgres.transaction(async () => {
    const added = await task.delay();

    expect(steps).toEqual([]);

    return added;
  });

  await expect(
    postgres.transaction(async () => {
      await task.delay();
      throw new Error('rollback');
    }),
  ).rejects.toThrow('rollback');

  expect(steps).toEqual([
    expect.objectContaining({ step: 'enqueue', job: id, added: true }),
  ]);
});
