import { randomUUID } from 'node:crypto';

import { startTimer } from '@devmoods/observability';
import { type JobFunction, create, type WorkerOptions } from 'faktory-worker';

import {
  JOB_ID_CONTEXT_KEY,
  requestContext,
  setRequestContext,
} from './context.js';
import { getLogger } from './logger.js';

const logger = getLogger('faktory');

export interface JobsOptions<QueueName extends string> {
  queues: QueueName[];
  faktory?: typeof create;
}

export type AnyJobContext = Record<string, any>;

export interface JobOptions<QueueName extends string> {
  retry?: number;
  priority?: number;
  at?: Date | string;
  queue?: QueueName;
}

type JobFn<Arguments, Context extends AnyJobContext> = (
  input: Arguments,
  ctx: Context,
) => undefined | Promise<any>;

export function createJobs<
  QueueName extends string,
  GlobalContext extends AnyJobContext,
>({ queues, faktory: createFactory = create }: JobsOptions<QueueName>) {
  const faktory = createFactory();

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
      async delay(args?: Parameters<JobFn<Arguments, GlobalContext>>[0]) {
        const jid = randomUUID();
        let client: Awaited<ReturnType<typeof faktory.connect>> | undefined;
        let enqueueFailed = false;
        let enqueueError: any;
        let closeFailed = false;
        let closeError: any;
        try {
          client = await faktory.connect();
          const j = client.job(jobName, args);
          j.jid = jid;
          j.queue = options.queue || queues[0];
          Object.assign(j, options);
          await j.push();
        } catch (error: any) {
          enqueueFailed = true;
          enqueueError = error;
          logger.error(error, 'failed to create job', {
            jobId: jid,
            jobName,
            args: JSON.stringify(args),
          });
        } finally {
          if (client) {
            try {
              await client.close();
            } catch (error: any) {
              closeFailed = true;
              closeError = error;
            }
          }
        }
        if (closeFailed) {
          logger.error(closeError, 'failed to close faktory client', {
            jobId: jid,
            jobName,
          });
        }
        if (enqueueFailed) {
          throw enqueueError;
        }
        if (closeFailed) {
          throw closeError;
        }
        return jid;
      },
      async execute(
        args: Parameters<JobFn<Arguments, GlobalContext>>[0],
        context: GlobalContext,
      ) {
        try {
          const result = await fn(args, context);
          return result;
        } catch (error: any) {
          logger.error(error);
          throw error;
        }
      },
    };
  }

  return { job, queues };
}

export type Job = ReturnType<ReturnType<typeof createJobs>['job']>;

export interface FaktoryWorkerOptions<GlobalContext> {
  jobs: unknown[];
  queues: string[];
  faktory?: typeof create;
  jobContext?: GlobalContext;
}

export { createFaktoryWorker as createJobWorker };

export async function createFaktoryWorker<GlobalContext>({
  queues,
  jobs,
  faktory: createFactory = create,
  jobContext,
}: FaktoryWorkerOptions<GlobalContext>) {
  const faktory = createFactory();

  const filter = (j: unknown): j is Job =>
    !!Object.prototype.hasOwnProperty.call(j, '$job');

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

  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.once(signal, onSignal);
  }
  /* c8 ignore end */

  return {
    async start(workerOptions: WorkerOptions = {}) {
      try {
        logger.info('faktory started', {
          queues,
          availableJobs: availableJobs.map((j) => j.jobName),
        });

        faktory.use(async (ctx, next) => {
          const jobId = ctx.job.jid;
          const timer = startTimer();

          logger.info('job started', {
            jobName: ctx.job.jobtype,
            jobId,
          });

          await requestContext.run(new Map(), async () => {
            setRequestContext(JOB_ID_CONTEXT_KEY, jobId);
            await next();
          });

          const duration = timer.getDuration();

          logger.info('job succeeded', {
            jobName: ctx.job.jobtype,
            jobId,
            duration,
          });
        });

        await faktory.work({
          queues,
          ...workerOptions,
        });
      } catch (error: any) {
        logger.error(error);
        process.exit(1);
      }
    },
    async stop() {
      return faktory.stop();
    },
  };
}
