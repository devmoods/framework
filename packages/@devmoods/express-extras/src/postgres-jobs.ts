import { randomUUID } from 'node:crypto';
import * as diagnosticsChannel from 'node:diagnostics_channel';

import { startTimer } from '@devmoods/observability';
import { escapePostgresIdentifier, type Postgres } from '@devmoods/postgres';

import {
  type EventStreamSubscriber,
  PostgresEventStreamBackend,
  postgresChannelName,
} from './channels.js';
import {
  JOB_ID_CONTEXT_KEY,
  requestContext,
  setRequestContext,
} from './context.js';
import {
  checkFailedJobsLimit,
  type EnqueueTraceStep,
  type FailedJob,
  type Job,
  type JobBackend,
  type JobClaimTrace,
  jobErrorText,
  type JobsTraceState,
  type JobSubmission,
  type JobWorkerOptions,
  type JobWorkerTraceState,
  type JobWorkerTraceStep,
  PermanentJobError,
  recordJobLag,
  recordJobRun,
  type ListFailedJobsOptions,
  type RetryFailedJobsOptions,
} from './jobs.js';
import { getLogger } from './logger.js';

const logger = getLogger('postgres-jobs');
const defaultTable = 'express_extras_jobs';
// How often a worker looks for jobs while it can not hear about new ones.
const pollMs = 1000;
// A longer timer than this fires at once.
const maxTimerMs = 2 ** 31 - 1;

/**
 * The table for `PostgresJobBackend`. Put it in a migration. Give the same
 * `table` as to the backend, if you change it.
 */
export function postgresJobsTableSql({
  table = defaultTable,
}: { table?: string } = {}) {
  const name = escapePostgresIdentifier(table);
  const index = (suffix: string) =>
    escapePostgresIdentifier(`${table}_${suffix}`);
  return `create table ${name} (
  id text primary key,
  queue text not null,
  job_name text not null,
  -- null when the job has no arguments
  args jsonb,
  priority double precision not null default 0,
  run_at timestamptz not null default now(),
  -- failed runs so far
  attempts integer not null default 0,
  max_retries integer not null default 25,
  -- the worker that runs the job, until locked_until
  locked_by uuid,
  locked_until timestamptz,
  failed_at timestamptz,
  last_error text,
  created_at timestamptz not null default now()
);

-- Jobs that wait. The first finds the next ones by priority when many are
-- due, the second the due ones when many are scheduled for later.
create index ${index('due')} on ${name} (queue, priority desc, run_at) where failed_at is null and locked_by is null;
create index ${index('waiting')} on ${name} (queue, run_at) where failed_at is null and locked_by is null;
-- Jobs that run, to find leases that ended.
create index ${index('running')} on ${name} (queue, locked_until) where locked_by is not null;
`;
}

/**
 * A whole migration file for the table: `postgresJobsTableSql()`, then
 * `-- ROLLBACK --` and the SQL that drops the table. `manage jobs-migration`
 * prints it.
 */
export function postgresJobsMigrationSql({
  table = defaultTable,
}: { table?: string } = {}) {
  return `-- postgresJobsTableSql() from @devmoods/express-extras

${postgresJobsTableSql({ table })}
-- ROLLBACK --

drop table ${escapePostgresIdentifier(table)};
`;
}

class Rollback extends Error {}

/**
 * Columns, indexes and constraints of the table that `table` finds on the
 * search path, as the backend does, with the schema left out.
 */
async function describeTable(postgres: Postgres, table: string) {
  const rows = await postgres.all<{ name: string; definition: string }>(
    `WITH t AS (
      SELECT c.oid, quote_ident(n.nspname) || '.' AS schema
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.oid = to_regclass(quote_ident($1))
    )
    SELECT 'column ' || a.attname AS name,
        concat_ws(' ', format_type(a.atttypid, a.atttypmod),
          CASE WHEN a.attnotnull THEN 'not null' END,
          'default ' || pg_get_expr(d.adbin, d.adrelid)) AS definition
      FROM t
      JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum > 0 AND NOT a.attisdropped
      LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
    UNION ALL
    SELECT 'index ' || i.relname,
        replace(pg_get_indexdef(i.oid), ' ON ' || t.schema, ' ON ')
      FROM t
      JOIN pg_index x ON x.indrelid = t.oid
      JOIN pg_class i ON i.oid = x.indexrelid
    UNION ALL
    SELECT 'constraint ' || c.conname, pg_get_constraintdef(c.oid)
      FROM t JOIN pg_constraint c ON c.conrelid = t.oid
    ORDER BY name`,
    [table],
  );
  return new Map(rows.map(({ name, definition }) => [name, definition]));
}

/**
 * How the jobs table in the database differs from `postgresJobsTableSql()`:
 * one line per missing, extra or changed column, index or constraint, and none
 * when they match. It checks the table the backend uses: the first one on the
 * search path. Run it in a test after the migrations, so an upgrade that changes the
 * table fails the test until a new migration changes yours too. It makes the
 * table from `postgresJobsTableSql()` in a schema of its own, in a transaction
 * that it rolls back, so the user needs the CREATE privilege on the database.
 */
export async function postgresJobsTableDiff(
  postgres: Postgres,
  { table = defaultTable }: { table?: string } = {},
): Promise<string[]> {
  const actual = await describeTable(postgres, table);
  let expected = new Map<string, string>();
  const schema = escapePostgresIdentifier(
    `jobs_check_${randomUUID().replaceAll('-', '')}`,
  );
  try {
    await postgres.transaction(async () => {
      await postgres.query(`CREATE SCHEMA ${schema}`);
      await postgres.query(`SET LOCAL search_path TO ${schema}`);
      await postgres.query(postgresJobsTableSql({ table }));
      expected = await describeTable(postgres, table);
      throw new Rollback();
    });
  } catch (error) {
    if (!(error instanceof Rollback)) {
      throw error;
    }
  }
  if (actual.size === 0) {
    return [`table ${table} is missing`];
  }
  const diff: string[] = [];

  for (const [name, definition] of expected) {
    const found = actual.get(name);
    if (found === undefined) {
      diff.push(`${name} is missing: ${definition}`);
    } else if (found !== definition) {
      diff.push(`${name} is ${found}, should be ${definition}`);
    }
  }
  for (const [name, definition] of actual) {
    if (!expected.has(name)) {
      diff.push(`${name} is extra: ${definition}`);
    }
  }
  return diff;
}

export interface PostgresJobBackendOptions {
  /** The table from `postgresJobsTableSql()`. Defaults to `express_extras_jobs`. */
  table?: string;
  /** Reservation lifetime in milliseconds. Defaults to 30 seconds. */
  leaseMs?: number;
  /**
   * How many jobs one worker runs at the same time. Jobs can then end in
   * another order than they started. Defaults to 1.
   */
  concurrency?: number;
  /**
   * An idle worker waits for a new job, or for the next scheduled job or
   * lease, but at most this long, in milliseconds. Defaults to 5 seconds.
   */
  idleMs?: number;
  /**
   * Where workers connect to `LISTEN` for new jobs. Defaults to the connection
   * string of `postgres`. Set it when queries go through PgBouncer in
   * transaction mode.
   */
  listenConnectionString?: string;
}

interface JobRow {
  id: string;
  queue: string;
  job_name: string;
  args: unknown;
  no_args: boolean;
  attempts: number;
  max_retries: number;
  /** Seconds since the job was due. */
  lag_seconds: number;
}

/**
 * Each step of `PostgresJobBackend` and its workers, for tests that check
 * runs of the code against the model in `specs/jobs/postgres_jobs.qnt`. The
 * events are only published while the channel has a subscriber.
 *
 * @internal The events follow the model, and can change in any version.
 */
export const postgresJobsTraceChannel = diagnosticsChannel.channel(
  'devmoods:express-extras:postgres-jobs',
);

/**
 * One step of the model. A step of a statement is published when it is
 * done, or when the transaction it ran in commits.
 */
export type PostgresJobsTraceStep =
  | JobWorkerTraceStep
  | EnqueueTraceStep
  | {
      /** `retryFailedJob()` (`id`) or `retryFailedJobs()`. */
      step: 'retryFailed';
      id?: string;
      queue?: string;
      jobName?: string;
      count: number;
    }
  | {
      step: 'deleteFailed';
      /** Without `before`: all failed jobs. */
      all: boolean;
      count: number;
    }
  | {
      /** A claim returned. */
      step: 'claimed';
      worker: number;
      limit: number;
      jobs: JobClaimTrace[];
    }
  | {
      /** `nextDueMs()` returned. */
      step: 'nextDue';
      worker: number;
      /** It calls `wait()`. */
      sleeps: boolean;
      /** A job is due now: the timer fires at once. */
      now: boolean;
    };

export type PostgresJobsTraceEvent = PostgresJobsTraceStep & {
  /** The backend object. */
  source: object;
  /** The workers just before the step. */
  state: JobsTraceState;
};

const checkPositive = (name: string, value: number | undefined) => {
  if (value !== undefined && (!Number.isFinite(value) || value <= 0)) {
    throw new RangeError(`${name} must be a positive finite number`);
  }
};

/**
 * Persistent, at least once job processing in a PostgreSQL table. A job added
 * inside `postgres.transaction()` is saved, and the workers hear about it, only
 * when the transaction commits.
 */
export class PostgresJobBackend implements JobBackend {
  private postgres: Postgres;
  private options: PostgresJobBackendOptions;
  private table: string;
  /** The state of each worker in the trace. */
  private traceWorkers = new Set<() => JobWorkerTraceState>();
  private workerCount = 0;

  constructor(postgres: Postgres, options: PostgresJobBackendOptions = {}) {
    checkPositive('leaseMs', options.leaseMs);
    checkPositive('idleMs', options.idleMs);
    if (
      options.concurrency !== undefined &&
      (!Number.isInteger(options.concurrency) || options.concurrency < 1)
    ) {
      throw new RangeError('concurrency must be a positive integer');
    }
    this.postgres = postgres;
    this.options = options;
    this.table = escapePostgresIdentifier(options.table ?? defaultTable);
  }

  private get namespace() {
    return `jobs:${this.options.table ?? defaultTable}`;
  }

  private get leaseMs() {
    return Math.min(this.options.leaseMs ?? 30_000, maxTimerMs);
  }

  private trace(step: PostgresJobsTraceStep) {
    if (!postgresJobsTraceChannel.hasSubscribers) {
      return;
    }
    const event: PostgresJobsTraceEvent = {
      ...step,
      source: this,
      state: { workers: [...this.traceWorkers].map((state) => state()) },
    };
    postgresJobsTraceChannel.publish(event);
  }

  /**
   * The step of a statement that is done: now, or when the transaction it
   * ran in commits, as the workers see it then. Only with a subscriber, so
   * the trace never adds a hook to a transaction of the app.
   */
  private traceOnCommit(step: PostgresJobsTraceStep) {
    if (!postgresJobsTraceChannel.hasSubscribers) {
      return;
    }
    const transaction = this.postgres.getCurrentTransaction();
    if (transaction) {
      transaction.onCommit(() => this.trace(step));
    } else {
      this.trace(step);
    }
  }

  async enqueue(job: JobSubmission) {
    const at = job.at == null ? undefined : new Date(job.at);
    if (at && !Number.isFinite(at.getTime())) {
      throw new RangeError('Invalid job schedule');
    }
    if (job.priority != null && !Number.isFinite(job.priority)) {
      throw new RangeError('Invalid job priority');
    }
    if (job.retry != null && (!Number.isInteger(job.retry) || job.retry < 0)) {
      throw new RangeError('Invalid job retry count');
    }
    const columns = `${this.table} (id, queue, job_name, args, priority, run_at, max_retries)`;
    const values = `$1::text, $2::text, $3::text, $4::jsonb, $5::double precision,
      COALESCE($6::timestamptz, now()), $7::integer`;
    // With a key, the job is not added while one with the same id waits or
    // runs. A failed job does not hold the key, so it is deleted first.
    // The insert reads what the delete returns, so it runs after it.
    // DO NOTHING does not lock the row, so a transaction that adds
    // a job does not keep a worker from ending the job that runs.
    const insert =
      job.key === undefined
        ? `job AS (
          INSERT INTO ${columns} VALUES (${values})
          RETURNING id
        )`
        : `failed AS (
          DELETE FROM ${this.table} WHERE id = $1 AND failed_at IS NOT NULL
          RETURNING id
        ), job AS (
          INSERT INTO ${columns}
          SELECT ${values} WHERE (SELECT count(*) FROM failed) >= 0
          ON CONFLICT (id) DO NOTHING
          RETURNING id
        )`;
    // One statement, so the job and the wakeup are in the same transaction.
    // Postgres sends the wakeup when it commits. A scheduled job wakes the
    // workers too, so they wait for it.
    const result = await this.postgres.query(
      `WITH ${insert}
      SELECT pg_notify($8, '') FROM job`,
      [
        job.jid,
        job.queue,
        job.jobName,
        job.args === undefined ? null : JSON.stringify(job.args),
        job.priority ?? 0,
        at ?? null,
        job.retry ?? 25,
        postgresChannelName(this.namespace, job.queue),
      ],
    );
    // No row: a job with the same key waits or runs.
    const added = result.rowCount === 1;
    this.traceOnCommit({
      step: 'enqueue',
      job: job.jid,
      keyed: job.key !== undefined,
      scheduled: at !== undefined && at.getTime() > Date.now(),
      queue: job.queue,
      jobName: job.jobName,
      retry: job.retry ?? 25,
      added,
    });
    return added;
  }

  /**
   * Deletes jobs that failed before `before` (default: now).
   * Returns how many it deleted.
   */
  async deleteFailedJobs({ before }: { before?: Date } = {}) {
    const result = await this.postgres.query(
      `DELETE FROM ${this.table} WHERE failed_at IS NOT NULL AND failed_at < $1`,
      [before ?? new Date()],
    );
    const count = Number(result.rowCount);
    this.traceOnCommit({
      step: 'deleteFailed',
      all: before === undefined,
      count,
    });
    return count;
  }

  async listFailedJobs({
    queue,
    limit = 100,
  }: ListFailedJobsOptions = {}): Promise<FailedJob[]> {
    checkFailedJobsLimit(limit);
    const rows = await this.postgres.all<{
      id: string;
      queue: string;
      job_name: string;
      args: unknown;
      no_args: boolean;
      attempts: number;
      failed_at: Date;
      last_error: string | null;
    }>(
      `SELECT id, queue, job_name, args, args IS NULL AS no_args, attempts,
        failed_at, last_error
      FROM ${this.table}
      WHERE failed_at IS NOT NULL AND ($1::text IS NULL OR queue = $1)
      ORDER BY failed_at DESC, id
      LIMIT $2`,
      [queue ?? null, limit],
    );
    return rows.map((row) => ({
      id: row.id,
      jobName: row.job_name,
      queue: row.queue,
      args: row.no_args ? undefined : row.args,
      attempts: row.attempts,
      failedAt: row.failed_at,
      lastError: row.last_error,
    }));
  }

  async retryFailedJob(id: string) {
    return (await this.retry({ id })) === 1;
  }

  async retryFailedJobs({ queue, jobName }: RetryFailedJobsOptions = {}) {
    return this.retry({ queue, jobName });
  }

  /**
   * Gives failed jobs all their retries again and wakes the workers of their
   * queues. In a transaction, so the workers hear about the jobs when they
   * can take them.
   */
  private async retry(where: {
    id?: string;
    queue?: string;
    jobName?: string;
  }) {
    const retried = await this.postgres.transaction(async () => {
      const queues = await this.postgres.all<{ queue: string; count: number }>(
        `WITH retried AS (
          UPDATE ${this.table}
          SET failed_at = NULL, attempts = 0, run_at = now()
          WHERE failed_at IS NOT NULL
            AND ($1::text IS NULL OR id = $1)
            AND ($2::text IS NULL OR queue = $2)
            AND ($3::text IS NULL OR job_name = $3)
          RETURNING queue
        )
        SELECT queue, count(*)::integer AS count FROM retried GROUP BY queue`,
        [where.id ?? null, where.queue ?? null, where.jobName ?? null],
      );
      if (queues.length > 0) {
        await this.postgres.query(
          `SELECT pg_notify(channel, '') FROM unnest($1::text[]) AS channel`,
          [
            queues.map(({ queue }) =>
              postgresChannelName(this.namespace, queue),
            ),
          ],
        );
      }
      return queues.reduce((sum, { count }) => sum + count, 0);
    });
    this.traceOnCommit({ step: 'retryFailed', ...where, count: retried });
    return retried;
  }

  /**
   * Takes up to `limit` due jobs, highest priority first. Jobs that wait are
   * found one queue at a time, and jobs whose lease ended apart, so each can
   * use its own index. Before PostgreSQL 18, which has no skip scan, one case
   * can still be slow: many jobs scheduled for later with a higher priority
   * than the due ones. Postgres may then read all of those before it finds a
   * due job, unless it picks the `waiting` index and a sort.
   */
  private async claim(queues: string[], limit: number, lockId: string) {
    const result = await this.postgres.query<JobRow>(
      `WITH waiting AS (
        -- One queue at a time, so each can read its index in order. Lock here
        -- with SKIP LOCKED so concurrent workers do not pick the same rows and
        -- retry. With more than one queue (or with expired leases) this locks
        -- more rows than the claim takes; another worker claiming at the same
        -- time skips those too, so it can take a lower-priority job first.
        -- DISTINCT avoids locking the same row twice if a queue is listed more
        -- than once.
        SELECT waiting.* FROM (
          SELECT DISTINCT queue FROM unnest($1::text[]) AS q (queue)
        ) AS q,
        LATERAL (
          SELECT id, priority, run_at FROM ${this.table}
          WHERE queue = q.queue AND failed_at IS NULL
            AND locked_by IS NULL AND run_at <= now()
          -- No id here: it is not in the index. Jobs added without a
          -- schedule in one transaction have the same run_at, and each
          -- claim would then read and sort all of them.
          ORDER BY priority DESC, run_at
          LIMIT $2
          FOR UPDATE SKIP LOCKED
        ) AS waiting
      ), expired AS (
        SELECT id, priority, run_at FROM ${this.table}
        WHERE queue = ANY($1::text[]) AND locked_by IS NOT NULL
          AND locked_until <= now()
        ORDER BY priority DESC, run_at, id
        LIMIT $2
        FOR UPDATE SKIP LOCKED
      ), due AS (
        SELECT id FROM (
          SELECT id, priority, run_at FROM waiting
          UNION ALL
          SELECT id, priority, run_at FROM expired
        ) AS candidates
        ORDER BY priority DESC, run_at, id
        LIMIT $2
      )
      UPDATE ${this.table} AS job
      SET locked_by = $3, locked_until = now() + $4::double precision * interval '1 millisecond'
      FROM due
      WHERE job.id = due.id
      RETURNING job.id, job.queue, job.job_name, job.args,
        job.args IS NULL AS no_args, job.attempts, job.max_retries,
        EXTRACT(EPOCH FROM now() - job.run_at)::double precision AS lag_seconds`,
      [queues, limit, lockId, this.leaseMs],
    );
    return result.rows;
  }

  /**
   * Milliseconds until a job is due or a lease ends, or Infinity. Reads one
   * row per queue from the indexes, also with many scheduled jobs.
   */
  private async nextDueMs(queues: string[]) {
    const row = await this.postgres.get<{ due_ms: number | null }>(
      `SELECT (EXTRACT(EPOCH FROM LEAST(
        (SELECT min(waiting.run_at) FROM unnest($1::text[]) AS q (queue),
          LATERAL (
            SELECT run_at FROM ${this.table}
            WHERE queue = q.queue AND failed_at IS NULL AND locked_by IS NULL
            ORDER BY run_at LIMIT 1
          ) AS waiting),
        (SELECT min(running.locked_until) FROM unnest($1::text[]) AS q (queue),
          LATERAL (
            SELECT locked_until FROM ${this.table}
            WHERE queue = q.queue AND locked_by IS NOT NULL
            ORDER BY locked_until LIMIT 1
          ) AS running)
      ) - now()) * 1000)::double precision AS due_ms`,
      [queues],
    );
    return row.due_ms ?? Infinity;
  }

  private async renew(id: string, lockId: string) {
    const result = await this.postgres.query(
      `UPDATE ${this.table} SET locked_until = now() + $3::double precision * interval '1 millisecond'
      WHERE id = $1 AND locked_by = $2`,
      [id, lockId, this.leaseMs],
    );
    return result.rowCount === 1;
  }

  /** Returns whether it still held the lease. */
  private async succeed(id: string, lockId: string) {
    const result = await this.postgres.query(
      `DELETE FROM ${this.table} WHERE id = $1 AND locked_by = $2`,
      [id, lockId],
    );
    return result.rowCount === 1;
  }

  private async fail(
    row: JobRow,
    lockId: string,
    error: unknown,
    failed: boolean,
  ) {
    const attempt = row.attempts + 1;
    const delayMs = failed ? 0 : Math.min(60_000, 1000 * 2 ** (attempt - 1));
    const result = await this.postgres.query(
      `UPDATE ${this.table}
      SET attempts = attempts + 1,
        run_at = now() + $3::double precision * interval '1 millisecond',
        failed_at = CASE WHEN $4::boolean THEN now() END,
        last_error = $5,
        locked_by = NULL,
        locked_until = NULL
      WHERE id = $1 AND locked_by = $2`,
      [row.id, lockId, delayMs, failed, jobErrorText(error)],
    );
    return result.rowCount === 1;
  }

  createWorker<GlobalContext>({
    jobs,
    queues,
    jobContext,
  }: JobWorkerOptions<GlobalContext>) {
    const availableJobs = new Map(
      jobs
        .filter(
          (job): job is Job =>
            !!job && Object.prototype.hasOwnProperty.call(job, '$job'),
        )
        .map((job) => [job.jobName, job]),
    );
    const concurrency = this.options.concurrency ?? 1;
    const idleMs = Math.min(this.options.idleMs ?? 5000, maxTimerMs);
    const maxListenDelay = Math.max(idleMs, 60_000);
    const inFlight = new Set<Promise<void>>();
    const events = new PostgresEventStreamBackend(this.postgres, {
      namespace: this.namespace,
      listenConnectionString: this.options.listenConnectionString,
    });
    let running = false;
    let loop: Promise<void> | undefined;
    let wake: (() => void) | undefined;
    // Jobs were added or ended while the worker looked, so look again.
    let jobsChanged = false;
    const onJobsChanged = () => {
      jobsChanged = true;
      wake?.();
    };

    // For the trace: what the loop does, and the runs, numbered.
    const worker = this.workerCount++;
    let phase: JobWorkerTraceState['phase'] = 'loop';
    let timerKind: JobWorkerTraceState['timer'] = 'none';
    let runCount = 0;
    const traceState = (): JobWorkerTraceState => ({
      worker,
      running,
      phase,
      timer: timerKind,
      jobsChanged,
      listening,
      inFlight: inFlight.size,
    });

    const trace = (step: PostgresJobsTraceStep) => this.trace(step);
    const { traceWorkers } = this;

    // Hears about new jobs. While it does not listen, the worker polls.
    let listening = false;
    let listenAttempt: object | undefined;
    let subscriber: EventStreamSubscriber | undefined;
    let listenLater: NodeJS.Timeout | undefined;
    // Doubles each time LISTEN fails, so a lasting failure does not log often.
    let listenDelay = idleMs;

    const listen = () => {
      const attempt = {};
      listenAttempt = attempt;
      const failed = (error: Error) => {
        if (listenAttempt !== attempt) {
          return;
        }
        listenAttempt = undefined;
        trace({ step: 'listenFails', worker });
        const wasListening = listening;
        listening = false;
        subscriber?.close();
        subscriber = undefined;
        logger.error(error, 'postgres job worker polls, listens again later');
        listenLater = setTimeout(listen, listenDelay);
        listenDelay = Math.min(listenDelay * 2, maxListenDelay);
        // An idle worker waits up to idleMs for a wakeup that can not come
        // now, so it looks again, and then polls.
        if (wasListening) {
          wake?.();
        }
      };
      events
        .createSubscriber({ onError: failed })
        .then(async (created) => {
          if (listenAttempt !== attempt) {
            created.close();
            return;
          }
          subscriber = created;
          await created.subscribe(queues, () => {
            trace({ step: 'deliver', worker });
            onJobsChanged();
          });
          trace({ step: 'listenUp', worker });
          listening = true;
          listenDelay = idleMs;
          // Jobs added before LISTEN were not heard.
          onJobsChanged();
        })
        .catch(failed);
    };

    const unlisten = () => {
      listenAttempt = undefined;
      clearTimeout(listenLater);
      listening = false;
      subscriber?.close();
      subscriber = undefined;
    };

    // How long wait() waits: until the timer of its kind, or a job is due.
    const timeout = (kind: 'idle' | 'poll', dueMs: number) =>
      Math.max(0, Math.min(kind === 'idle' ? idleMs : pollMs, dueMs));

    const wait = (ms: number, kind: 'idle' | 'poll') =>
      new Promise<void>((resolve) => {
        phase = 'sleep';
        timerKind = kind;
        const done = () => {
          phase = 'loop';
          timerKind = 'none';
          wake = undefined;
          resolve();
        };
        const timer = setTimeout(() => {
          trace({ step: 'timerFires', worker });
          done();
        }, ms);
        wake = () => {
          clearTimeout(timer);
          done();
        };
      });

    /**
     * Runs the job, and ends it. Returns whether the end held the lease, or
     * undefined when Postgres did not answer.
     */
    const processJob = async (row: JobRow, lockId: string, number: number) => {
      const registered = availableJobs.get(row.job_name);
      const timer = startTimer();
      const log = { jobName: row.job_name, jobId: row.id };
      recordJobLag(row.job_name, row.queue, row.lag_seconds);
      const heartbeat = setInterval(() => {
        // now() in Postgres is this or later, on the same clock.
        const sent = Date.now();
        this.renew(row.id, lockId).then(
          (renewed) => {
            trace({
              step: 'heartbeat',
              worker,
              run: number,
              renewed,
              leaseEnds: Math.floor(sent + this.leaseMs),
            });
            if (!renewed) {
              logger.warn('job lost its reservation, it can run twice', log);
            }
          },
          (error: Error) => logger.error(error),
        );
      }, this.leaseMs / 3);
      let jobError: unknown;
      let succeeded = false;
      try {
        if (!registered) {
          throw new Error(`Unknown job: ${row.job_name}`);
        }
        logger.info('job started', log);
        await requestContext.run(new Map(), async () => {
          setRequestContext(JOB_ID_CONTEXT_KEY, row.id);
          await registered.execute(
            row.no_args ? undefined : row.args,
            jobContext ?? {},
          );
        });
        succeeded = true;
      } catch (error) {
        jobError = error;
        logger.error(error as Error, 'job failed', log);
      } finally {
        clearInterval(heartbeat);
      }
      const permanent = jobError instanceof PermanentJobError;
      trace({
        step: 'jobReturns',
        worker,
        run: number,
        threw: !succeeded,
        permanent,
      });
      const failed =
        !registered || permanent || row.attempts + 1 > row.max_retries;
      recordJobRun(
        row.job_name,
        row.queue,
        succeeded ? 'succeeded' : failed ? 'failed' : 'retried',
        timer.getDuration(),
      );
      try {
        if (succeeded) {
          const ended = await this.succeed(row.id, lockId);
          logger.info('job succeeded', {
            ...log,
            duration: timer.getDuration(),
          });
          return ended;
        }
        return await this.fail(row, lockId, jobError, failed);
      } catch (error) {
        // The job is still reserved, so it runs again when its lease ends.
        logger.error(
          error as Error,
          'Postgres did not save that the job ended, it can run again',
          log,
        );
        return undefined;
      }
    };

    const run = (row: JobRow, lockId: string, number: number) => {
      let ended: boolean | undefined;
      const job = processJob(row, lockId, number)
        .then((result) => {
          ended = result;
        })
        .finally(() => {
          trace({
            step: 'finish',
            worker,
            run: number,
            outcome: ended === undefined ? 'error' : 'ok',
            applied: ended === true,
          });
          inFlight.delete(job);
          // A failed job is scheduled again, maybe before the next wakeup.
          onJobsChanged();
        });
      inFlight.add(job);
    };

    const work = async () => {
      while (running) {
        // At concurrency: idleMs
        let kind: 'idle' | 'poll' = 'idle';
        let ms = timeout(kind, Infinity);
        try {
          if (inFlight.size < concurrency) {
            trace({ step: 'claimStart', worker });
            jobsChanged = false;
            const limit = concurrency - inFlight.size;
            const lockId = randomUUID();
            const sent = Date.now();
            const claimed = (await this.claim(queues, limit, lockId)).map(
              (row) => ({ row, number: runCount++ }),
            );
            const claimedAt = Date.now();
            trace({
              step: 'claimed',
              worker,
              limit,
              jobs: claimed.map(({ row, number }) => ({
                run: number,
                job: row.id,
                attempts: row.attempts,
                registered: availableJobs.has(row.job_name),
                claimedAt,
                leaseEnds: Math.floor(sent + this.leaseMs),
              })),
            });
            for (const { row, number } of claimed) {
              run(row, lockId, number);
            }
            if (claimed.length === limit) {
              continue;
            }
            phase = 'nextDue';
            // +1: the job is due when run_at is at most now.
            const dueMs = (await this.nextDueMs(queues)) + 1;
            kind = listening ? 'idle' : 'poll';
            ms = timeout(kind, dueMs);
            trace({
              step: 'nextDue',
              worker,
              sleeps: running && !jobsChanged,
              now: ms === 0,
            });
            phase = 'loop';
          } else {
            trace({ step: 'full', worker });
            jobsChanged = false;
          }
        } catch (error) {
          trace({ step: 'loopFails', worker });
          phase = 'loop';
          logger.error(error as Error, 'postgres job worker error');
          // Wait also when jobs changed, so a database that is down is not
          // asked again at once.
          kind = 'poll';
          ms = timeout(kind, Infinity);
          jobsChanged = false;
        }
        if (running && !jobsChanged) {
          await wait(ms, kind);
        }
      }
      await Promise.all(inFlight);
    };

    return {
      async start() {
        if (running) {
          return;
        }
        if (loop) {
          await loop;
          /* v8 ignore next 3 -- @preserve */
          if (running) {
            return;
          }
        }
        running = true;
        trace({ step: 'start', worker, queues, concurrency });
        traceWorkers.add(traceState);
        logger.info('postgres job worker started', { queues });
        listen();
        // start() waits for this before it starts a new loop.
        loop = work().finally(() => {
          loop = undefined;
          traceWorkers.delete(traceState);
        });
      },
      async stop() {
        trace({ step: 'stop', worker });
        running = false;
        unlisten();
        wake?.();
        await loop;
      },
    };
  }
}
