import { randomUUID } from 'node:crypto';

import { metrics } from '@devmoods/observability';
import { type create } from 'faktory-worker';

import { FaktoryJobBackend } from './faktory.js';
import { getLogger } from './logger.js';

const logger = getLogger('jobs');

export type AnyJobContext = Record<string, any>;

export interface JobOptions<QueueName extends string> {
  retry?: number;
  priority?: number;
  at?: Date | string;
  queue?: QueueName;
}

export interface JobSubmission {
  jid: string;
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

export interface JobBackend {
  enqueue(job: JobSubmission): Promise<void>;
  createWorker(options: JobWorkerOptions<any>): Promise<JobWorker> | JobWorker;
  /** Closes what the backend keeps open to add jobs, if anything. */
  close?(): Promise<void>;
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

/**
 * Runs `record`, and logs what it throws. A metrics adapter that fails must
 * not change how a job ends.
 */
function safely(record: () => void) {
  try {
    record();
  } catch (error) {
    logger.error(error as Error, 'could not record job metrics');
  }
}

/** Records `job_duration_seconds` for one run of a job. */
export function recordJobRun(
  job: string,
  queue: string,
  outcome: JobOutcome,
  seconds: number,
) {
  safely(() =>
    metrics.distribution('job_duration_seconds', seconds, {
      job,
      queue,
      outcome,
    }),
  );
}

/**
 * Records `job_lag_seconds`: how long a job waited for a worker after it was
 * due. Not recorded when the backend does not know when the job was due.
 */
export function recordJobLag(job: string, queue: string, seconds: number) {
  if (Number.isFinite(seconds)) {
    safely(() =>
      metrics.distribution('job_lag_seconds', Math.max(0, seconds), {
        job,
        queue,
      }),
    );
  }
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
      async delay(args?: Arguments) {
        const jid = randomUUID();
        const queue = options.queue ?? queues[0];
        if (!queue) {
          throw new Error(`Job "${jobName}" requires a queue`);
        }
        try {
          await jobBackend.enqueue({
            ...options,
            jid,
            jobName,
            args,
            queue,
          });
        } catch (error: any) {
          let serializedArgs: string | undefined;
          try {
            serializedArgs = JSON.stringify(args);
          } catch {
            serializedArgs = '[unserializable]';
          }
          logger.error(error, 'failed to create job', {
            jobId: jid,
            jobName,
            args: serializedArgs,
          });
          throw error;
        }
        safely(() =>
          metrics.increment('jobs_enqueued_total', 1, { job: jobName, queue }),
        );
        return jid;
      },
      async execute(args: Arguments, context: GlobalContext) {
        try {
          return await fn(args, context);
        } catch (error: any) {
          logger.error(error);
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
}: JobWorkerOptions<GlobalContext>) {
  return backend.createWorker(options);
}
