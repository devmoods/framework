import { randomUUID } from 'node:crypto';

// Must be `import type`: inline type specifiers leave
// `import {} from 'faktory-worker'` in the output, and then every app needs
// faktory-worker installed.
// oxlint-disable-next-line import/consistent-type-specifier-style
import type { create } from 'faktory-worker';

import { metrics } from '@devmoods/observability';

import { FaktoryJobBackend } from './faktory.js';
import { getLogger } from './logger.js';

const logger = getLogger('jobs');

export type AnyJobContext = Record<string, any>;

/**
 * Throw from a job to skip its remaining automatic retries in Postgres and
 * Redis. The failed job can still be retried by hand. Faktory decides its
 * own retries.
 */
export class PermanentJobError extends Error {
  override name = 'PermanentJobError';
}

export interface JobOptions<QueueName extends string> {
  retry?: number;
  priority?: number;
  at?: Date | string;
  queue?: QueueName;
}

/**
 * Options for one call to `delay()`. `at`, `priority`, `retry` and `queue`
 * replace the options of the job definition. One that is `undefined` does not.
 */
export interface DelayOptions<
  QueueName extends string = string,
> extends JobOptions<QueueName> {
  /**
   * Adds the job only if no job of the same name with this key waits or runs.
   * The job id is then the job name and the key, `<jobName>:<key>`, and
   * `delay()` returns it also when it did not add the job. The job that waits
   * keeps its own options, also `at`. A job that is done or in the failed
   * list does not hold the key. Not for Faktory.
   */
  key?: string;
}

// Job ids must fit in a Postgres index, at most 2704 bytes.
const maxKeyBytes = 1000;

export interface JobSubmission {
  jid: string;
  /**
   * From `delay(args, { key })`. `jid` is then made from the job name and the
   * key, and the backend must not add the job when a job with the same `jid`
   * waits or runs.
   */
  key?: string;
  jobName: string;
  args: unknown;
  queue: string;
  retry?: number;
  priority?: number;
  at?: Date | string;
}

export interface JobWorker {
  start(options?: any): Promise<void>;
  stop(): Promise<void>;
}

/** A failed job with no automatic retry scheduled. */
export interface FailedJob {
  id: string;
  jobName: string;
  queue: string;
  args: unknown;
  /** How many times it ran and failed. */
  attempts: number;
  failedAt: Date;
  /**
   * The error of the last run, cut at 10 000 characters. `null` for Redis jobs
   * that failed before express-extras saved it.
   */
  lastError: string | null;
}

export interface ListFailedJobsOptions {
  /** Only jobs in this queue. */
  queue?: string;
  /** At most this many jobs, the last to fail first. Defaults to 100. */
  limit?: number;
}

export interface RetryFailedJobsOptions {
  /** Only jobs in this queue. */
  queue?: string;
  /** Only jobs with this name. */
  jobName?: string;
}

export interface JobBackend {
  /**
   * Adds the job. Returns `false` when it did not, because a job with the same
   * `key` waits or runs.
   */
  enqueue(job: JobSubmission): Promise<void | boolean>;
  createWorker(options: JobWorkerOptions<any>): JobWorker;
  /** Closes what the backend keeps open to add jobs, if anything. */
  close?(): Promise<void>;
  /** Failed jobs, the last to fail first. */
  listFailedJobs?(options?: ListFailedJobsOptions): Promise<FailedJob[]>;
  /**
   * Runs a failed job again now, with all its retries. Returns `false` when no
   * failed job has this id, or when the job has a key that another job holds.
   */
  retryFailedJob?(id: string): Promise<boolean>;
  /**
   * Runs the failed jobs again now. Returns how many. A job with a key that
   * another job holds stays failed.
   */
  retryFailedJobs?(options?: RetryFailedJobsOptions): Promise<number>;
  /**
   * Deletes failed jobs that failed before `before` (default: now). Returns
   * how many.
   */
  deleteFailedJobs?(options?: { before?: Date }): Promise<number>;
}

const maxErrorLength = 10_000;

/** The text a backend saves for a failed run: the stack, or the value. */
export function jobErrorText(error: unknown) {
  let text: string;
  try {
    // `stack` can be set to anything, like a number.
    text =
      error instanceof Error && typeof error.stack === 'string'
        ? error.stack
        : String(error);
  } catch {
    // A value that String() can not make text of, like Object.create(null).
    // The run must still end as failed.
    text = Object.prototype.toString.call(error);
  }
  return text.slice(0, maxErrorLength);
}

/**
 * The state of one worker of `PostgresJobBackend` or `RedisJobBackend`, for
 * the trace checks against the models in `specs/jobs`. Only workers that
 * run, or whose loop has not ended yet, are in the trace.
 *
 * @internal The events follow the models, and can change in any version.
 */
export interface JobWorkerTraceState {
  /** Numbered per backend, in the order they are made. */
  worker: number;
  /** `running`: false after `stop()`, until the loop ended. */
  running: boolean;
  /**
   * loop: it claims, or is about to. nextDue: it asks when the next job is
   * due (Postgres). sleep: in `wait()`.
   */
  phase: 'loop' | 'nextDue' | 'sleep';
  /** The timer of `wait()`: `idleMs`, `pollMs`, or none (Redis, at `concurrency`). */
  timer: 'idle' | 'poll' | 'none';
  jobsChanged: boolean;
  listening: boolean;
  inFlight: number;
}

/** A job a claim took. Runs are numbered per worker. */
export interface JobClaimTrace {
  run: number;
  /** The job id. */
  job: string;
  /** Failed runs so far: `attempts` (Postgres) or `attempt` (Redis). */
  attempts: number;
  /** A job the worker has: one it does not have fails at once. */
  registered: boolean;
  /**
   * When the claim took the job, by the clock of the server, or later. In
   * ms since the epoch, like `leaseEnds`.
   */
  claimedAt: number;
  /**
   * When the lease the claim took ends, or earlier: never after it, or the
   * trace check fails on code that is right.
   */
  leaseEnds: number;
}

/** The steps of a worker that both backends have. */
export type JobWorkerTraceStep =
  | {
      step: 'start';
      worker: number;
      queues: string[];
      concurrency: number;
    }
  | {
      /**
       * stop: `stop()`. full: a turn of the loop at `concurrency`, that
       * waits. claimStart: `jobsChanged = false`, and the claim is sent.
       * loopFails: the claim, or `nextDueMs()`, failed. timerFires: the timer
       * of `wait()`. deliver: a wakeup reached the worker. listenUp: `LISTEN`
       * or `SUBSCRIBE` works. listenFails: it failed.
       */
      step:
        | 'stop'
        | 'full'
        | 'claimStart'
        | 'loopFails'
        | 'timerFires'
        | 'deliver'
        | 'listenUp'
        | 'listenFails';
      worker: number;
    }
  | {
      step: 'jobReturns';
      worker: number;
      run: number;
      threw: boolean;
      permanent: boolean;
    }
  | {
      step: 'heartbeat';
      worker: number;
      run: number;
      renewed: boolean;
      /** When the lease ends after the renewal, or earlier. */
      leaseEnds: number;
    }
  | {
      /** `succeed()` or `fail()` (Postgres), the finish script (Redis). */
      step: 'finish';
      worker: number;
      run: number;
      /** error: the worker got an error. */
      outcome: 'ok' | 'error';
      /** It still held the lease, and ended the job. */
      applied: boolean;
    }
  /** Something that is not in the model, like a job changed by hand. */
  | { step: 'outOfModel'; reason: string };

/** The steps of `enqueue()` that both backends have. */
export interface EnqueueTraceStep {
  step: 'enqueue';
  job: string;
  keyed: boolean;
  /** Due later than now. */
  scheduled: boolean;
  queue: string;
  jobName: string;
  retry: number;
  added: boolean;
}

export interface JobsTraceState {
  workers: JobWorkerTraceState[];
}

export function checkFailedJobsLimit(limit: number) {
  if (!Number.isInteger(limit) || limit < 1) {
    throw new RangeError('limit must be a positive integer');
  }
}

export interface JobWorkerOptions<GlobalContext> {
  jobs: unknown[];
  queues: string[];
  jobContext?: GlobalContext;
  backend?: JobBackend;
}

export interface JobsOptions<QueueName extends string> {
  queues: QueueName[];
  backend?: JobBackend;
  /** @deprecated Pass `new FaktoryJobBackend({ faktory })` as backend. */
  faktory?: typeof create;
}

/** How a run ended: done, scheduled to run again, or given up on. */
export type JobOutcome = 'succeeded' | 'retried' | 'failed';

// A metrics adapter that throws does not change how a job ends: `metrics`
// catches and reports the errors of its adapters.

/** Records `job_duration_seconds` for one run of a job. */
export function recordJobRun(
  job: string,
  queue: string,
  outcome: JobOutcome,
  seconds: number,
) {
  metrics.distribution('job_duration_seconds', seconds, {
    job,
    queue,
    outcome,
  });
}

/**
 * Records `job_lag_seconds`: how long a job waited for a worker after it was
 * due. Not recorded when the backend does not know when the job was due.
 */
export function recordJobLag(job: string, queue: string, seconds: number) {
  if (Number.isFinite(seconds)) {
    metrics.distribution('job_lag_seconds', Math.max(0, seconds), {
      job,
      queue,
    });
  }
}

/** The job options in `options` that are not `undefined`. */
function definedJobOptions<QueueName extends string>({
  retry,
  priority,
  at,
  queue,
}: JobOptions<QueueName>): JobOptions<QueueName> {
  return Object.fromEntries(
    Object.entries({ retry, priority, at, queue }).filter(
      ([, value]) => value !== undefined,
    ),
  );
}

type JobFn<Arguments, Context extends AnyJobContext> = (
  input: Arguments,
  ctx: Context,
) => undefined | Promise<any>;

export function createJobs<
  QueueName extends string,
  GlobalContext extends AnyJobContext,
>({
  queues,
  backend,
  // oxlint-disable-next-line typescript/no-deprecated -- deprecated `faktory` option is still supported until it is removed from JobsOptions
  faktory,
}: JobsOptions<QueueName>) {
  const jobBackend = backend ?? new FaktoryJobBackend({ faktory });

  function job<Arguments>(
    optionsOrFn: JobOptions<QueueName> | JobFn<Arguments, GlobalContext>,
    fnOrUndefined?: JobFn<Arguments, GlobalContext>,
  ) {
    const fn = typeof optionsOrFn === 'function' ? optionsOrFn : fnOrUndefined;
    const options = typeof optionsOrFn === 'function' ? {} : optionsOrFn;
    if (!fn) {
      throw new Error(
        'job() must get a function as the first or second argument',
      );
    }
    const jobName = fn.name;
    if (!jobName) {
      throw new Error('Can not create job without a name');
    }

    return {
      $job: true,
      jobName,
      options,
      async delay(
        args?: Arguments,
        delayOptions: DelayOptions<QueueName> = {},
      ) {
        const { key } = delayOptions;
        if (
          key !== undefined &&
          (typeof key !== 'string' ||
            key === '' ||
            Buffer.byteLength(key) > maxKeyBytes)
        ) {
          throw new RangeError(
            `Job key must be a string of 1 to ${maxKeyBytes} bytes`,
          );
        }
        // Only the queue of a call: one from the job definition was not
        // checked before, and a worker may listen on it.
        if (
          delayOptions.queue !== undefined &&
          !queues.includes(delayOptions.queue)
        ) {
          throw new RangeError(
            `Job "${jobName}" got queue "${String(delayOptions.queue)}", which is not one of the queues`,
          );
        }
        const jid = key === undefined ? randomUUID() : `${jobName}:${key}`;
        const jobOptions = { ...options, ...definedJobOptions(delayOptions) };
        const queue = jobOptions.queue ?? queues[0];
        if (!queue) {
          throw new Error(`Job "${jobName}" requires a queue`);
        }
        let added: void | boolean;
        try {
          added = await jobBackend.enqueue({
            ...jobOptions,
            jid,
            key,
            jobName,
            args,
            queue,
          });
        } catch (error: any) {
          // Do not log `args`: jobs can carry secrets such as login links or
          // one-time codes, and error logs go to logger outputs such as Sentry.
          logger.error(error, 'failed to create job', {
            jobId: jid,
            jobName,
          });
          throw error;
        }
        if (added === false) {
          logger.info('job with this key waits or runs, not added', {
            jobId: jid,
            jobName,
          });
        } else {
          metrics.increment('jobs_enqueued_total', 1, {
            job: jobName,
            queue,
          });
        }
        return jid;
      },
      async execute(args: Arguments, context: GlobalContext) {
        try {
          return await fn(args, context);
        } catch (error) {
          // Each worker reports PermanentJobError once with the job id.
          if (!(error instanceof PermanentJobError)) {
            logger.error(error);
          }
          throw error;
        }
      },
    };
  }

  return { job, queues, backend: jobBackend };
}

export type Job = ReturnType<ReturnType<typeof createJobs>['job']>;

export function createJobWorker<GlobalContext>({
  backend = new FaktoryJobBackend(),
  ...options
}: JobWorkerOptions<GlobalContext>): JobWorker {
  return backend.createWorker(options);
}
