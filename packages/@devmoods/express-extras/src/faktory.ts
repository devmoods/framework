// Must be `import type`: inline type specifiers leave
// `import {} from 'faktory-worker'` in the output, and then every app needs
// faktory-worker installed.
// oxlint-disable-next-line import/consistent-type-specifier-style
import type {
  create,
  FaktoryControl,
  JobFunction,
  WorkerOptions,
} from 'faktory-worker';

import { startTimer } from '@devmoods/observability';

import {
  JOB_ID_CONTEXT_KEY,
  requestContext,
  setRequestContext,
} from './context.js';
import { importOptional } from './importOptional.js';
import {
  type Job,
  type JobBackend,
  type JobSubmission,
  type JobWorkerOptions,
  PermanentJobError,
  recordJobLag,
  recordJobRun,
} from './jobs.js';
import { getLogger } from './logger.js';

export {
  createJobs,
  createJobWorker,
  type AnyJobContext,
  type DelayOptions,
  type FailedJob,
  type Job,
  type JobBackend,
  type JobOptions,
  type JobSubmission,
  type JobWorker,
  type JobWorkerOptions,
  type JobsOptions,
  type ListFailedJobsOptions,
  PermanentJobError,
  type RetryFailedJobsOptions,
} from './jobs.js';

const logger = getLogger('faktory');

/**
 * faktory-worker is an optional peer dependency, so it is loaded the first
 * time a Faktory backend or worker needs it. Apps on another backend do not
 * need it installed.
 */
const loadFaktory = async () =>
  (
    await importOptional(
      'faktory-worker',
      () => import('faktory-worker'),
      'FaktoryJobBackend',
      { dev: false },
    )
  ).create;

export interface FaktoryJobBackendOptions {
  faktory?: typeof create;
  /**
   * Jobs added at the same time, or soon after each other, share one client
   * and its connections. It closes when no job was added for this many
   * milliseconds, so a script that adds a job can still exit. Defaults to 1000.
   */
  keepAliveMs?: number;
}

type FaktoryClient = Awaited<ReturnType<ReturnType<typeof create>['connect']>>;

/** Fields the Faktory server adds to a job, that `JobPayload` leaves out. */
interface FaktoryServerFields {
  /** When the job went into its queue, also after a schedule or retry. */
  enqueued_at?: string;
  /** Set after the first failure. */
  failure?: { retry_count?: number };
}

/**
 * Whether the Faktory server retries the job that just failed. It counts
 * retries from 0, so it retries while that count is below `retry`. `retry` 0
 * drops the job and -1 makes it dead at once.
 */
const willRetry = (
  retry: number | undefined,
  failure?: { retry_count?: number },
) => {
  const retryCount = failure ? (failure.retry_count ?? 0) + 1 : 0;
  return retryCount < (retry ?? 25);
};

export class FaktoryJobBackend implements JobBackend {
  private createFactory?: typeof create;
  private keepAliveMs: number;
  private client?: Promise<FaktoryClient>;
  /** Enqueues that use the client now. */
  private users = 0;
  private closeLater?: NodeJS.Timeout;

  constructor({ faktory, keepAliveMs = 1000 }: FaktoryJobBackendOptions = {}) {
    if (!Number.isFinite(keepAliveMs) || keepAliveMs < 0) {
      throw new RangeError('keepAliveMs must be a non-negative finite number');
    }
    this.createFactory = faktory;
    // A longer timer than this fires at once.
    this.keepAliveMs = Math.min(keepAliveMs, 2 ** 31 - 1);
  }

  private useClient() {
    clearTimeout(this.closeLater);
    this.users++;
    if (!this.client) {
      const client = (async () => {
        const createFactory = this.createFactory ?? (await loadFaktory());
        return createFactory().connect();
      })();
      this.client = client;
      // The next enqueue connects again.
      client.catch(() => {
        if (this.client === client) {
          this.client = undefined;
        }
      });
    }
    return this.client;
  }

  private releaseClient() {
    this.users--;
    if (this.users === 0) {
      this.closeLater = setTimeout(() => void this.close(), this.keepAliveMs);
    }
  }

  async enqueue({ jid, key, jobName, args, queue, ...options }: JobSubmission) {
    if (key !== undefined) {
      // Unique jobs are only in Faktory Enterprise, and not by a key.
      throw new Error(
        'FaktoryJobBackend does not support job keys. Use the Redis or Postgres backend, or drop the key.',
      );
    }
    const connecting = this.useClient();
    try {
      const client = await connecting;
      const job = client.job(jobName, args);
      Object.assign(job, options);
      job.jid = jid;
      job.queue = queue;
      await job.push();
    } finally {
      this.releaseClient();
    }
  }

  /** Closes the client that adds jobs. The next job opens a new one. */
  async close() {
    clearTimeout(this.closeLater);
    const connecting = this.client;
    this.client = undefined;
    const client = await connecting?.catch(() => undefined);
    try {
      await client?.close();
    } catch (error) {
      logger.error(error as Error, 'failed to close faktory client');
    }
  }

  createWorker(options: JobWorkerOptions<any>) {
    return createFaktoryWorker({ ...options, faktory: this.createFactory });
  }
}

export interface FaktoryWorkerOptions<
  GlobalContext,
> extends JobWorkerOptions<GlobalContext> {
  faktory?: typeof create;
}

export function createFaktoryWorker<GlobalContext>({
  queues,
  jobs,
  faktory: createFactory,
  jobContext,
}: FaktoryWorkerOptions<GlobalContext>) {
  const filter = (j: unknown): j is Job =>
    j != null && Object.prototype.hasOwnProperty.call(j, '$job');
  const availableJobs = jobs.filter(filter);

  const setup = (createFaktory: typeof create) => {
    const faktory = createFaktory();

    for (const job of availableJobs) {
      faktory.register(job.jobName, (...args: any[]) => {
        return (job.execute as JobFunction)(...args, jobContext);
      });
    }
    return faktory;
  };
  // Made at once when the app gives its own `faktory`, else when start()
  // loads faktory-worker.
  let instance: Promise<FaktoryControl> | undefined = createFactory
    ? Promise.resolve(setup(createFactory))
    : undefined;
  const getFaktory = () => {
    if (!instance) {
      const loading = loadFaktory().then(setup);
      instance = loading;
      // The next start() tries again.
      loading.catch(() => {
        instance = undefined;
      });
    }
    return instance;
  };

  /* v8 ignore next -- @preserve */
  const onSignal = async (signal: string) => {
    logger.info('faktory worker received signal', { signal });
  };
  const signals = ['SIGTERM', 'SIGINT'] as const;
  const removeSignalListeners = () => {
    for (const signal of signals) {
      process.off(signal, onSignal);
    }
  };
  let middlewareRegistered = false;
  /** Counts stop() calls, so a start() that waited for the load sees one. */
  let stops = 0;

  return {
    async start(workerOptions: WorkerOptions = {}) {
      const stopsBefore = stops;
      const faktory = await getFaktory();
      if (stops !== stopsBefore) {
        // stop() was called while faktory-worker loaded.
        return;
      }
      // Added here, not when the worker is created, so a worker created at
      // module level adds no listeners. Removed first, so a second start()
      // does not add them twice.
      removeSignalListeners();
      for (const signal of signals) {
        process.once(signal, onSignal);
      }
      try {
        logger.info('faktory started', {
          queues,
          availableJobs: availableJobs.map((j) => j.jobName),
        });
        if (!middlewareRegistered) {
          faktory.use(async (ctx, next) => {
            const job = ctx.job as typeof ctx.job & FaktoryServerFields;
            const jobId = job.jid;
            const timer = startTimer();
            if (job.enqueued_at) {
              recordJobLag(
                job.jobtype,
                job.queue,
                (Date.now() - Date.parse(job.enqueued_at)) / 1000,
              );
            }
            logger.info('job started', { jobName: ctx.job.jobtype, jobId });
            try {
              await requestContext.run(new Map(), async () => {
                setRequestContext(JOB_ID_CONTEXT_KEY, jobId);
                await next();
              });
            } catch (error) {
              if (error instanceof PermanentJobError) {
                logger.error(error, 'job failed', {
                  jobName: job.jobtype,
                  jobId,
                });
              }
              recordJobRun(
                job.jobtype,
                job.queue,
                willRetry(job.retry, job.failure) ? 'retried' : 'failed',
                timer.getDuration(),
              );
              throw error;
            }
            recordJobRun(
              job.jobtype,
              job.queue,
              'succeeded',
              timer.getDuration(),
            );
            logger.info('job succeeded', {
              jobName: ctx.job.jobtype,
              jobId,
              duration: timer.getDuration(),
            });
          });
          middlewareRegistered = true;
        }
        await faktory.work({ queues, ...workerOptions });
      } catch (error) {
        // Rejects, so the app stops the resources that started. Before
        // faktory-worker 4.7.2, a failed work() keeps its client, which
        // connects again and again, and a second work() throws. stop()
        // closes it, so start() can be called again.
        removeSignalListeners();
        await faktory.stop().catch((stopError: unknown) => {
          logger.error(
            stopError,
            'failed to stop faktory after a failed start',
          );
        });
        throw error;
      }
    },
    async stop() {
      removeSignalListeners();
      stops++;
      const faktory = await instance?.catch(() => undefined);
      return faktory?.stop();
    },
  };
}
