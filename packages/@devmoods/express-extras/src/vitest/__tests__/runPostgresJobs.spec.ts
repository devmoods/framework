import { randomBytes } from 'node:crypto';

import { config } from '@devmoods/config';
import { createPostgres, type Postgres, sql } from '@devmoods/postgres';

import { useJobId } from '../../context.js';
import { createJobs } from '../../jobs.js';
import {
  PostgresJobBackend,
  postgresJobsTableSql,
} from '../../postgres-jobs.js';
import { createTransactionWrapper, runPostgresJobs } from '../index.js';

const database = `express_extras_run_jobs_${randomBytes(6).toString('hex')}`;
const serverUrl = new URL('/postgres', config.POSTGRES_URL).toString();
const url = new URL(`/${database}`, config.POSTGRES_URL).toString();
const server = createPostgres({ url: serverUrl });
const postgres: Postgres = createPostgres({ url });
const inTransaction = createTransactionWrapper(postgres);

beforeAll(async () => {
  await server.query(`CREATE DATABASE ${database}`);
  await postgres.query(postgresJobsTableSql());
  await postgres.query(postgresJobsTableSql({ table: 'other_jobs' }));
});

afterAll(async () => {
  await postgres.end();
  await server.query(`DROP DATABASE ${database} WITH (FORCE)`);
  await server.end();
});

/** Jobs that write down what they got. */
function setUp({ table }: { table?: string } = {}) {
  const { job } = createJobs<'default' | 'critical', { source?: string }>({
    queues: ['default', 'critical'],
    backend: new PostgresJobBackend(postgres, { table }),
  });
  const runs: unknown[] = [];

  return {
    job,
    runs,
    note: job(async function note(args: unknown) {
      runs.push(args);
    }),
  };
}

const countJobs = async () => {
  const { count } = await postgres.get<{ count: number }>(
    sql`SELECT count(*)::integer AS count FROM express_extras_jobs`,
  );
  return count;
};

test(
  'runs the jobs of the transaction in the order they were added, and removes them',
  inTransaction(async () => {
    const { note, runs } = setUp();
    const expected = Array.from({ length: 20 }, (_, i) => i);

    for (const i of expected) {
      // Every other one in a nested transaction, as in a request that has one
      await (i % 2 ? postgres.transaction(() => note.delay(i)) : note.delay(i));
    }

    expect(await runPostgresJobs(postgres, { jobs: [note] })).toEqual(
      expected.map(() => 'note'),
    );
    expect(runs).toEqual(expected);
    expect(await countJobs()).toBe(0);
    expect(await runPostgresJobs(postgres, { jobs: [note] })).toEqual([]);
  }),
);

describe('when Postgres reuses the space of old jobs', () => {
  const table = 'reused_jobs';
  const text = (length: number) => 'x'.repeat(length);

  beforeAll(async () => {
    // Pages of 7 old jobs. The first page gets some space, the second a lot.
    await postgres.query(postgresJobsTableSql({ table }));
    await postgres.query(`ALTER TABLE ${table} ALTER args SET STORAGE plain`);
    await postgres.query(
      `INSERT INTO ${table} (id, queue, job_name, args, failed_at)
      SELECT n, 'default', 'note', to_jsonb(repeat('x', 1000)), now()
      FROM generate_series(1, 70) AS n`,
    );
    await postgres.query(
      `DELETE FROM ${table} WHERE id::integer <= 2 OR id::integer BETWEEN 8 AND 14`,
    );
    await postgres.query(`VACUUM ${table}`);
  });

  test(
    'runs the jobs in the order they were added',
    inTransaction(async () => {
      const { note, runs } = setUp({ table });
      // The first three fill the second page. The last goes in the first.
      const expected = [text(3000), text(2900), text(1500), text(1000)];

      for (const args of expected) {
        await note.delay(args);
      }

      const stored = await postgres.all<{ args: string }>(
        `SELECT args FROM ${table} WHERE failed_at IS NULL ORDER BY ctid`,
      );

      expect(stored[0]!.args).toBe(expected.at(-1));

      await runPostgresJobs(postgres, { jobs: [note], table });

      expect(runs).toEqual(expected);
    }),
  );
});

test(
  'runs the highest priority first, from all queues',
  inTransaction(async () => {
    const { note, runs } = setUp();
    await note.delay('low', { priority: -1 });
    await note.delay('normal');
    await note.delay('high', { priority: 1, queue: 'critical' });

    await runPostgresJobs(postgres, { jobs: [note] });

    expect(runs).toEqual(['high', 'normal', 'low']);
  }),
);

test(
  'gives a job what a worker gives it: arguments from JSON, a context and a job id',
  inTransaction(async () => {
    const { job } = setUp();
    const runs: unknown[] = [];
    const task = job(async function task(args: unknown, context) {
      // oxlint-disable-next-line eslint-plugin-react-hooks/rules-of-hooks
      runs.push([args, context, useJobId()]);
    });
    const date = new Date();
    const withDate = await task.delay({ date, missing: undefined });
    const withNull = await task.delay(null);

    // The same list as for a worker, like Object.values() of a module
    await runPostgresJobs(postgres, {
      jobs: [null, 'text', () => {}, task],
      jobContext: { source: 'test' },
    });
    const withoutArgs = await task.delay();
    await runPostgresJobs(postgres, { jobs: [task] });

    expect(runs).toStrictEqual([
      [{ date: date.toISOString() }, { source: 'test' }, withDate],
      [null, { source: 'test' }, withNull],
      [undefined, {}, withoutArgs],
    ]);
  }),
);

test(
  'does not run a job of a nested transaction that was rolled back',
  inTransaction(async () => {
    const { note, runs } = setUp();

    await expect(
      postgres.transaction(async () => {
        await note.delay('dropped');
        throw new Error('no booking');
      }),
    ).rejects.toThrow('no booking');

    expect(await runPostgresJobs(postgres, { jobs: [note] })).toEqual([]);
    expect(runs).toEqual([]);
  }),
);

test(
  'runs a job when its `at` has come, also when that is after the transaction began',
  inTransaction(async () => {
    const { note, runs } = setUp();
    // So the time is later than now() of the transaction
    await new Promise((resolve) => setTimeout(resolve, 20));
    await note.delay('due', { at: new Date(Date.now() - 5) });
    await note.delay('later', { at: new Date(Date.now() + 60_000) });

    await runPostgresJobs(postgres, { jobs: [note] });

    expect(runs).toEqual(['due']);
    expect(await countJobs()).toBe(1);
  }),
);

test(
  'runs the jobs that a job adds, and a job holds its key while it runs',
  inTransaction(async () => {
    const { job, note, runs } = setUp();
    const parentJob = job(async function parent() {
      await parentJob.delay(undefined, { key: 'one' });
      await note.delay('from the parent');
    });
    await parentJob.delay(undefined, { key: 'one' });

    expect(
      await runPostgresJobs(postgres, { jobs: [parentJob, note] }),
    ).toEqual(['parent', 'note']);
    expect(runs).toEqual(['from the parent']);
  }),
);

test(
  'rejects with the error of a job, which stays and runs again in the next call',
  inTransaction(async () => {
    const { job, note, runs } = setUp();
    const error = new Error('no mail server');
    const send = vi.fn().mockRejectedValueOnce(error);
    const failing = job(function failing() {
      return send();
    });
    await failing.delay();
    await note.delay('after');
    const jobs = [failing, note];

    await expect(runPostgresJobs(postgres, { jobs })).rejects.toBe(error);
    expect(runs).toEqual([]);

    expect(await runPostgresJobs(postgres, { jobs })).toEqual([
      'failing',
      'note',
    ]);
    expect(send).toHaveBeenCalledTimes(2);
  }),
);

test(
  'rejects with the error of a query in a job',
  inTransaction(async () => {
    const { job } = setUp();
    const failing = job(async function failing() {
      await postgres.query('SELECT 1 / 0');
    });
    await failing.delay();

    await expect(
      runPostgresJobs(postgres, { jobs: [failing] }),
    ).rejects.toThrow('division by zero');
    // Postgres refuses all queries until the transaction is rolled back
    await expect(
      runPostgresJobs(postgres, { jobs: [failing] }),
    ).rejects.toThrow('current transaction is aborted');
  }),
);

test(
  'rejects when it does not know the job',
  inTransaction(async () => {
    const { note } = setUp();
    await note.delay('x');

    await expect(runPostgresJobs(postgres, { jobs: [] })).rejects.toThrow(
      'Unknown job: note. Add it to `jobs`.',
    );
  }),
);

test(
  'leaves jobs that used up their retries, and those a worker runs',
  inTransaction(async () => {
    const { note, runs } = setUp();
    const failed = await note.delay('failed');
    const running = await note.delay('running');
    await postgres.query(
      sql`UPDATE express_extras_jobs SET failed_at = now() WHERE id = ${failed}`,
    );
    await postgres.query(
      sql`UPDATE express_extras_jobs SET locked_by = gen_random_uuid(), locked_until = now() WHERE id = ${running}`,
    );

    expect(await runPostgresJobs(postgres, { jobs: [note] })).toEqual([]);
    expect(runs).toEqual([]);
  }),
);

test(
  'reads the table of the backend',
  inTransaction(async () => {
    const { note, runs } = setUp({ table: 'other_jobs' });
    await note.delay('other');

    expect(await runPostgresJobs(postgres, { jobs: [note] })).toEqual([]);

    await runPostgresJobs(postgres, { jobs: [note], table: 'other_jobs' });

    expect(runs).toEqual(['other']);
  }),
);
