import { AsyncLocalStorage } from 'async_hooks';
import { randomUUID } from 'crypto';

import { type JobFunction, create } from 'faktory-worker';

import { getLogger } from './logger.js';

const logger = getLogger('faktory');

const JOB_ID = 'jobId';

export interface JobsOptions {
  queueName: string;
}

export function createJobs({ queueName }: JobsOptions) {
  const faktory = create();

  function job<
    K extends Record<string, any>,
    T extends (input: K) => void | Promise<any>,
  >(fn: T) {
    const jobName = fn.name;

    let executionCount = 0;

    if (jobName == null) {
      throw new Error('Can not create job without a name');
    }

    return {
      $job: true,
      jobName,
      get executionCount() {
        return executionCount;
      },
      async delay(args?: Parameters<T>[0]) {
        const jid = randomUUID();
        try {
          const client = await faktory.connect();
          const j = client.job(jobName, args);
          j.jid = jid;
          j.queue = queueName;
          await j.push();
          await client.close();
        } catch (error: any) {
          logger.error(error, 'Failed to create job', {
            jobId: jid,
            jobName,
            args: JSON.stringify(args),
          });
        }
      },
      async execute(args: Parameters<T>[0]) {
        try {
          const result = await fn(args);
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

export type Task = ReturnType<ReturnType<typeof createJobs>['job']>;

export interface FaktoryWorkerOptions {
  jobs: unknown[];
  queueName: string;
}

const context = new AsyncLocalStorage<Map<string, string>>();

export function useJobId(): string | undefined {
  const store = context.getStore();
  if (store) {
    return store.get(JOB_ID);
  }
}

export async function createFaktoryWorker({
  queueName,
  jobs,
}: FaktoryWorkerOptions) {
  const faktory = create();

  const filter = (j: unknown): j is Task =>
    !!Object.prototype.hasOwnProperty.call(j, '$job');

  const availableJobs = jobs.filter(filter);

  for (const job of availableJobs) {
    faktory.register(job.jobName, job.execute as JobFunction);
  }

  return {
    async start() {
      try {
        logger.info('faktory started', {
          queueName,
          availableJobs: availableJobs.map((j) => j.jobName),
        });

        const getDurationInMilliseconds = (start: [number, number]) => {
          const NS_PER_SEC = 1e9;
          const NS_TO_S = 1e9;
          const diff = process.hrtime(start);

          return (diff[0] * NS_PER_SEC + diff[1]) / NS_TO_S;
        };

        faktory.use(async (ctx, next) => {
          const jobId = ctx.job.jid;
          const start = process.hrtime();

          await context.run(new Map(), async () => {
            const store = context.getStore();
            if (store) {
              store.set(JOB_ID, jobId);
            }
            await next();
          });

          const duration = getDurationInMilliseconds(start);

          logger.info('job succeeded', {
            jobName: ctx.job.jobtype,
            jobId,
            duration,
          });
        });

        await faktory.work({
          queues: [queueName],
        });
      } catch (error: any) {
        logger.error(error);
        process.exit(1);
      }
    },
  };
}
