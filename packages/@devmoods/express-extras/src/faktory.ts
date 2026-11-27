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
  type Job,
  type JobBackend,
  type JobOptions,
  type JobSubmission,
  type JobWorker,
  type JobWorkerOptions,
  type JobsOptions,
} from './jobs.js';

const logger = getLogger('faktory');

export interface FaktoryJobBackendOptions {
  faktory?: typeof create;
}

export class FaktoryJobBackend implements JobBackend {
  private createFactory: typeof create;

  constructor({ faktory = create }: FaktoryJobBackendOptions = {}) {
    this.createFactory = faktory;
  }

  async enqueue({ jid, jobName, args, queue, ...options }: JobSubmission) {
    const faktory = this.createFactory();
    let client: Awaited<ReturnType<typeof faktory.connect>> | undefined;
    let enqueueError: unknown;
    let closeError: unknown;
    try {
      client = await faktory.connect();
      const job = client.job(jobName, args);
      Object.assign(job, options);
      job.jid = jid;
      job.queue = queue;
      await job.push();
    } catch (error) {
      enqueueError = error;
    } finally {
      if (client) {
        try {
          await client.close();
        } catch (error) {
          closeError = error;
          logger.error(error as Error, 'failed to close faktory client', {
            jobId: jid,
            jobName,
          });
        }
      }
    }
    if (enqueueError) {
      throw enqueueError;
    }
    if (closeError) {
      throw closeError;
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
