import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';

import { type JobFunction, create, type WorkerOptions } from 'faktory-worker';

import { getLogger } from './logger.js';
import { startTimer } from './utils.js';

const logger = getLogger('faktory');

const JOB_ID = 'jobId';

export interface JobsOptions {
  queueName: string;
  faktory?: typeof create;
}

export type AnyJobContext = Record<string, any>;

export interface JobOptions {
  retry?: number;
  priority?: number;
  at?: Date | string;
}

export function createJobs<GlobalContext extends AnyJobContext>({
  queueName,
  faktory: createFactory = create,
}: JobsOptions) {
  const faktory = createFactory();

  function job<
    Arguments extends Record<string, any>,
    Fn extends (
      input: Arguments,
      ctx: GlobalContext,
    ) => undefined | Promise<any>,
  >(optionsOrFn: JobOptions | Fn, fnOrUndefined?: Fn) {
    const fn = typeof optionsOrFn === 'function' ? optionsOrFn : fnOrUndefined;
    const options = typeof optionsOrFn === 'function' ? {} : optionsOrFn;
    if (!fn) {
      throw new Error(
        'job() must get a function as the first or second argument',
      );
    }
    const jobName = fn.name;

    let executionCount = 0;

    if (!jobName) {
      throw new Error('Can not create job without a name');
    }

    return {
      $job: true,
      jobName,
      options,
      get executionCount() {
        return executionCount;
      },
      async delay(args?: Parameters<Fn>[0]) {
        const jid = randomUUID();
        try {
          const client = await faktory.connect();
          const j = client.job(jobName, args);
          j.jid = jid;
          j.queue = queueName;
          Object.assign(j, options);
          await j.push();
          await client.close();
        } catch (error: any) {
          logger.error(error, 'failed to create job', {
            jobId: jid,
            jobName,
            args: JSON.stringify(args),
          });
          throw error;
        }
        return jid;
      },
      async execute(args: Parameters<Fn>[0], context: GlobalContext) {
        try {
          const result = await fn(args, context);
          executionCount += 1;
          return result;
        } catch (error: any) {
          logger.error(error);
          throw error;
        }
      },
    };
  }

  return { job, queueName };
}

export type Job = ReturnType<ReturnType<typeof createJobs>['job']>;

export interface FaktoryWorkerOptions<GlobalContext> {
  jobs: unknown[];
  queueName: string;
  faktory?: typeof create;
  jobContext?: GlobalContext;
}

const context = new AsyncLocalStorage<Map<string, string>>();

export function useJobId(): string | undefined {
  const store = context.getStore();
  if (store) {
    return store.get(JOB_ID);
  }
}

export async function createFaktoryWorker<GlobalContext>({
  queueName,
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

  return {
    async start(workerOptions: WorkerOptions = {}) {
      try {
        logger.info('faktory started', {
          queueName,
          availableJobs: availableJobs.map((j) => j.jobName),
        });

        faktory.use(async (ctx, next) => {
          const jobId = ctx.job.jid;
          const timer = startTimer();

          await context.run(new Map(), async () => {
            const store = context.getStore();
            if (store) {
              store.set(JOB_ID, jobId);
            }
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
          queues: [queueName],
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
