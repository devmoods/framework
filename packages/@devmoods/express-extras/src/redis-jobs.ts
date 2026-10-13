import { config } from '@devmoods/config';
import { startTimer } from '@devmoods/observability';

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
import { type RedisClient } from './redis.js';

const logger = getLogger('redis-jobs');
const pollMs = 100;

interface RedisJob extends JobSubmission {
  attempt: number;
}

// One atomic claim moves due or abandoned jobs to the ready set, then reserves
// the highest priority job. A worker renews its reservation while it runs.
const claimScript = `
for _, source in ipairs({KEYS[2], KEYS[3]}) do
  local due = redis.call('ZRANGEBYSCORE', source, '-inf', ARGV[1], 'LIMIT', 0, 100)
  for _, job in ipairs(due) do
    if redis.call('ZREM', source, job) == 1 then
      redis.call('ZADD', KEYS[1], cjson.decode(job).priority or 0, job)
    end
  end
end
local claimed = redis.call('ZPOPMAX', KEYS[1], 1)
if #claimed == 0 then return nil end
redis.call('ZADD', KEYS[3], ARGV[2], claimed[1])
return claimed[1]
`;

const finishScript = `
if redis.call('ZREM', KEYS[1], ARGV[1]) == 1 and ARGV[2] ~= '' then
  redis.call('ZADD', KEYS[2], ARGV[3], ARGV[2])
end
`;

export interface RedisJobBackendOptions {
  /** Defaults to the configured Redis prefix followed by `jobs:`. */
  keyPrefix?: string;
  /** Reservation lifetime in milliseconds. Defaults to 30 seconds. */
  leaseMs?: number;
}

/** Persistent, at least once job processing using Redis sorted sets. */
export class RedisJobBackend implements JobBackend {
  private redis: RedisClient;
  private options: RedisJobBackendOptions;

  constructor(redis: RedisClient, options: RedisJobBackendOptions = {}) {
    this.redis = redis;
    this.options = options;
  }

  private key(queue: string, state: string) {
    return `${this.options.keyPrefix ?? `${config.REDIS_KEY_PREFIX}jobs:`}${queue}:${state}`;
  }

  private get leaseMs() {
    return this.options.leaseMs ?? 30_000;
  }

  async enqueue(job: JobSubmission) {
    const at = job.at == null ? Date.now() : new Date(job.at).getTime();
    if (!Number.isFinite(at)) {
      throw new RangeError('Invalid job schedule');
    }
    if (job.priority != null && !Number.isFinite(job.priority)) {
      throw new RangeError('Invalid job priority');
    }
    if (job.retry != null && (!Number.isInteger(job.retry) || job.retry < 0)) {
      throw new RangeError('Invalid job retry count');
    }
    const payload = JSON.stringify({ ...job, attempt: 0 });
    const scheduled = at > Date.now();
    await this.redis.zAdd(
      this.key(job.queue, scheduled ? 'scheduled' : 'ready'),
      {
        score: scheduled ? at : (job.priority ?? 0),
        value: payload,
      },
    );
  }

  private async claim(queue: string): Promise<RedisJob | null> {
    const now = Date.now();
    const value = await this.redis.eval(claimScript, {
      keys: [
        this.key(queue, 'ready'),
        this.key(queue, 'scheduled'),
        this.key(queue, 'processing'),
      ],
      arguments: [String(now), String(now + this.leaseMs)],
    });
    return value == null ? null : (JSON.parse(String(value)) as RedisJob);
  }

  private async finish(job: RedisJob, next?: RedisJob, failed = false) {
    const nextValue = next ? JSON.stringify(next) : '';
    const score = next
      ? failed
        ? Date.now()
        : Date.now() + Math.min(60_000, 1000 * 2 ** (next.attempt - 1))
      : 0;
    await this.redis.eval(finishScript, {
      keys: [
        this.key(job.queue, 'processing'),
        this.key(job.queue, failed ? 'failed' : 'scheduled'),
      ],
      arguments: [JSON.stringify(job), nextValue, String(score)],
    });
  }

  createWorker<GlobalContext>({
    jobs,
    queues,
    jobContext,
  }: JobWorkerOptions<GlobalContext>) {
    const claim = (queue: string) => this.claim(queue);
    const availableJobs = new Map(
      jobs
        .filter(
          (job): job is Job =>
            !!job && Object.prototype.hasOwnProperty.call(job, '$job'),
        )
        .map((job) => [job.jobName, job]),
    );
    let running = false;
    let loop: Promise<void> | undefined;
    let wake: (() => void) | undefined;
    let queueIndex = 0;

    const wait = () =>
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, pollMs);
        wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });

    const processJob = async (job: RedisJob) => {
      const registered = availableJobs.get(job.jobName);
      const timer = startTimer();
      const heartbeat = setInterval(() => {
        void this.redis
          .zAdd(
            this.key(job.queue, 'processing'),
            {
              score: Date.now() + this.leaseMs,
              value: JSON.stringify(job),
            },
            { condition: 'XX' },
          )
          .catch((error) => logger.error(error));
      }, this.leaseMs / 3);
      try {
        if (!registered) {
          throw new Error(`Unknown job: ${job.jobName}`);
        }
        logger.info('job started', { jobName: job.jobName, jobId: job.jid });
        await requestContext.run(new Map(), async () => {
          setRequestContext(JOB_ID_CONTEXT_KEY, job.jid);
          await registered.execute(job.args, jobContext ?? {});
        });
        await this.finish(job);
        logger.info('job succeeded', {
          jobName: job.jobName,
          jobId: job.jid,
          duration: timer.getDuration(),
        });
      } catch (error) {
        logger.error(error as Error, 'job failed', {
          jobName: job.jobName,
          jobId: job.jid,
        });
        const next = { ...job, attempt: job.attempt + 1 };
        const failed = next.attempt > (job.retry ?? 25) || !registered;
        await this.finish(job, next, failed);
      } finally {
        clearInterval(heartbeat);
      }
    };

    return {
      async start() {
        if (running) {
          return;
        }
        running = true;
        logger.info('redis job worker started', { queues });
        loop = (async () => {
          while (running) {
            try {
              let found = false;
              for (let i = 0; i < queues.length && running; i++) {
                const queue = queues[queueIndex++ % queues.length];
                const job = await claim(queue);
                if (job) {
                  found = true;
                  await processJob(job);
                  break;
                }
              }
              if (!found && running) {
                await wait();
              }
            } catch (error) {
              logger.error(error as Error, 'redis job worker error');
              if (running) {
                await wait();
              }
            }
          }
        })();
      },
      async stop() {
        running = false;
        wake?.();
        await loop;
      },
    };
  }
}
