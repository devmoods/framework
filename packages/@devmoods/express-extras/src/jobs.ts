import { randomUUID } from 'node:crypto';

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

/** Options for one call to `delay()`. */
export interface DelayOptions {
  /**
   * Adds the job only if no job of the same name with this key waits or runs.
   * The job id is then the job name and the key, `<jobName>:<key>`, and
   * `delay()` returns it also when it did not add the job. A job that is done,
   * or used up its retries, does not hold the key. Not for Faktory.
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
      async delay(args?: Arguments, { key }: DelayOptions = {}) {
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
        const jid = key === undefined ? randomUUID() : `${jobName}:${key}`;
        const queue = options.queue ?? queues[0];
        if (!queue) {
          throw new Error(`Job "${jobName}" requires a queue`);
        }
        try {
          await jobBackend.enqueue({
            ...options,
            jid,
            key,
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
