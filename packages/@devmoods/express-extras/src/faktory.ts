import { startTimer } from '@devmoods/observability';
import { type JobFunction, create, type WorkerOptions } from 'faktory-worker';

import {
  JOB_ID_CONTEXT_KEY,
  requestContext,
  setRequestContext,
} from './context.js';
import {
  type Job,
  type JobBackend,
  type JobSubmission,
  type JobWorkerOptions,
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
  type RetryFailedJobsOptions,
} from './jobs.js';

const logger = getLogger('faktory');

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

export class FaktoryJobBackend implements JobBackend {
  private createFactory: typeof create;
  private keepAliveMs: number;
  private client?: Promise<FaktoryClient>;
  /** Enqueues that use the client now. */
  private users = 0;
  private closeLater?: NodeJS.Timeout;

  constructor({
    faktory = create,
    keepAliveMs = 1000,
  }: FaktoryJobBackendOptions = {}) {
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
      const client = this.createFactory().connect();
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

export async function createFaktoryWorker<GlobalContext>({
  queues,
  jobs,
  faktory: createFactory = create,
  jobContext,
}: FaktoryWorkerOptions<GlobalContext>) {
  const faktory = createFactory();
  const filter = (j: unknown): j is Job =>
    j != null && Object.prototype.hasOwnProperty.call(j, '$job');
  const availableJobs = jobs.filter(filter);

  for (const job of availableJobs) {
    faktory.register(job.jobName, (...args: any[]) => {
      return (job.execute as JobFunction)(...args, jobContext);
    });
  }

  /* v8 ignore next -- @preserve */
  const onSignal = async (signal: string) => {
    logger.info('faktory worker received signal', { signal });
  };
  const signals = ['SIGTERM', 'SIGINT'] as const;
  for (const signal of signals) {
    process.once(signal, onSignal);
  }
  let middlewareRegistered = false;
  /* c8 ignore end */

  return {
    async start(workerOptions: WorkerOptions = {}) {
      try {
        logger.info('faktory started', {
          queues,
          availableJobs: availableJobs.map((j) => j.jobName),
        });
        if (!middlewareRegistered) {
          faktory.use(async (ctx, next) => {
            const jobId = ctx.job.jid;
            const timer = startTimer();
            logger.info('job started', { jobName: ctx.job.jobtype, jobId });
            await requestContext.run(new Map(), async () => {
              setRequestContext(JOB_ID_CONTEXT_KEY, jobId);
              await next();
            });
            logger.info('job succeeded', {
              jobName: ctx.job.jobtype,
              jobId,
              duration: timer.getDuration(),
            });
          });
          middlewareRegistered = true;
        }
        await faktory.work({ queues, ...workerOptions });
      } catch (error: any) {
        logger.error(error);
        process.exit(1);
      }
    },
    async stop() {
      for (const signal of signals) {
        process.off(signal, onSignal);
      }
      return faktory.stop();
    },
  };
}
