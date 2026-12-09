import { config } from '@devmoods/config';
import { startTimer } from '@devmoods/observability';
import { TimeoutError, TimeoutReadError } from 'redis';

import {
  JOB_ID_CONTEXT_KEY,
  requestContext,
  setRequestContext,
} from './context.js';
import {
  type Job,
  type JobBackend,
  type JobSubmission,
  type JobOutcome,
  type JobWorkerOptions,
  recordJobLag,
  recordJobRun,
} from './jobs.js';
import { getLogger } from './logger.js';
import { defineLuaScript, runLuaScript, type RedisClient } from './redis.js';

const logger = getLogger('redis-jobs');
// How often a worker looks for jobs while it cannot hear about new ones.
const pollMs = 100;

interface RedisJob extends JobSubmission {
  attempt: number;
  /** When the job is due, in ms. Missing in jobs added by older versions. */
  runAt?: number;
}

// One atomic claim moves due or abandoned jobs to the ready set, then reserves
// the highest priority job. A worker renews its reservation while it runs.
// Without a job, it returns when the next scheduled job or lease is due.
const claimScript = defineLuaScript(`
for _, source in ipairs({KEYS[2], KEYS[3]}) do
  local due = redis.call('ZRANGEBYSCORE', source, '-inf', ARGV[1], 'LIMIT', 0, 100)
  for _, job in ipairs(due) do
    if redis.call('ZREM', source, job) == 1 then
      redis.call('ZADD', KEYS[1], tonumber(cjson.decode(job).priority) or 0, job)
    end
  end
end
local claimed = redis.call('ZPOPMAX', KEYS[1], 1)
if #claimed == 0 then
  local nextAt = nil
  for _, source in ipairs({KEYS[2], KEYS[3]}) do
    local first = redis.call('ZRANGE', source, 0, 0, 'WITHSCORES')
    if #first > 0 and (nextAt == nil or tonumber(first[2]) < nextAt) then
      nextAt = tonumber(first[2])
    end
  end
  return nextAt
end
redis.call('ZADD', KEYS[3], ARGV[2], claimed[1])
return claimed[1]
`);

const finishScript = defineLuaScript(`
if redis.call('ZREM', KEYS[1], ARGV[1]) == 1 and ARGV[2] ~= '' then
  redis.call('ZADD', KEYS[2], ARGV[3], ARGV[2])
end
`);

export interface RedisJobBackendOptions {
  /** Defaults to the configured Redis prefix followed by `jobs:`. */
  keyPrefix?: string;
  /** Reservation lifetime in milliseconds. Defaults to 30 seconds. */
  leaseMs?: number;
  /**
   * How many jobs one worker runs at the same time. Jobs can then end in
   * another order than they started. Defaults to 1.
   */
  concurrency?: number;
  /**
   * How long a worker that stops waits for Redis to answer a command, in
   * milliseconds. Does not limit the running job. Defaults to 5 seconds.
   */
  stopTimeoutMs?: number;
  /**
   * An idle worker waits for a new job, or for the next scheduled job or
   * lease, but at most this long, in milliseconds. It covers jobs that were
   * added without a wakeup, for example by an older version. Defaults to 5
   * seconds.
   */
  idleMs?: number;
}

class NoAnswerError extends Error {
  constructor() {
    super('Redis did not answer before the worker stopped');
  }
}

/** Persistent, at least once job processing using Redis sorted sets. */
export class RedisJobBackend implements JobBackend {
  private redis: RedisClient;
  private options: RedisJobBackendOptions;

  constructor(redis: RedisClient, options: RedisJobBackendOptions = {}) {
    if (
      options.leaseMs !== undefined &&
      (!Number.isFinite(options.leaseMs) || options.leaseMs <= 0)
    ) {
      throw new RangeError('leaseMs must be a positive finite number');
    }
    if (
      options.stopTimeoutMs !== undefined &&
      (!Number.isFinite(options.stopTimeoutMs) || options.stopTimeoutMs < 0)
    ) {
      throw new RangeError(
        'stopTimeoutMs must be a non-negative finite number',
      );
    }
    if (
      options.concurrency !== undefined &&
      (!Number.isInteger(options.concurrency) || options.concurrency < 1)
    ) {
      throw new RangeError('concurrency must be a positive integer');
    }
    if (
      options.idleMs !== undefined &&
      (!Number.isFinite(options.idleMs) || options.idleMs <= 0)
    ) {
      throw new RangeError('idleMs must be a positive finite number');
    }
    this.redis = redis;
    this.options = options;
  }

  private key(queue: string, state: string) {
    return `${this.options.keyPrefix ?? `${config.REDIS_KEY_PREFIX}jobs:`}${queue}:${state}`;
  }

  private get leaseMs() {
    return this.options.leaseMs ?? 30_000;
  }

  private get stopTimeoutMs() {
    // A longer timer than this fires at once.
    return Math.min(this.options.stopTimeoutMs ?? 5000, 2 ** 31 - 1);
  }

  private get idleMs() {
    return Math.min(this.options.idleMs ?? 5000, 2 ** 31 - 1);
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
    const payload = JSON.stringify({ ...job, attempt: 0, runAt: at });
    const scheduled = at > Date.now();
    // Wakes idle workers, also for a scheduled job, so they wait for it. Sent
    // in the same tick, so it reaches Redis after the ZADD. Without the wakeup,
    // a worker still finds the job within `idleMs`, so it does not fail here.
    await Promise.all([
      this.redis.zAdd(this.key(job.queue, scheduled ? 'scheduled' : 'ready'), {
        score: scheduled ? at : (job.priority ?? 0),
        value: payload,
      }),
      this.redis
        .publish(this.key(job.queue, 'wakeup'), '')
        .catch((error: Error) =>
          logger.error(error, 'could not wake up redis job workers', {
            jobName: job.jobName,
            jobId: job.jid,
          }),
        ),
    ]);
  }

  /** Returns the claimed job, or when the next job is due (null: no jobs). */
  private async claim(
    queue: string,
  ): Promise<{ job: RedisJob; raw: string } | number | null> {
    const now = Date.now();
    const value = await runLuaScript(this.redis, claimScript, {
      keys: [
        this.key(queue, 'ready'),
        this.key(queue, 'scheduled'),
        this.key(queue, 'processing'),
      ],
      arguments: [String(now), String(now + this.leaseMs)],
    });
    if (value == null || typeof value === 'number') {
      return value as number | null;
    }
    const raw = String(value);
    return { job: JSON.parse(raw) as RedisJob, raw };
  }

  private async finish(
    raw: string,
    queue: string,
    next?: RedisJob,
    failed = false,
  ) {
    const score = next
      ? failed
        ? Date.now()
        : Date.now() + Math.min(60_000, 1000 * 2 ** (next.attempt - 1))
      : 0;
    const nextValue = next
      ? JSON.stringify(failed ? next : { ...next, runAt: score })
      : '';
    await runLuaScript(this.redis, finishScript, {
      keys: [
        this.key(queue, 'processing'),
        this.key(queue, failed ? 'failed' : 'scheduled'),
      ],
      arguments: [raw, nextValue, String(score)],
    });
  }

  createWorker<GlobalContext>({
    jobs,
    queues,
    jobContext,
  }: JobWorkerOptions<GlobalContext>) {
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
    let loopId = 0;
    let wake: (() => void) | undefined;
    let queueIndex = 0;
    const onStop = new Set<() => void>();
    const concurrency = this.options.concurrency ?? 1;
    const idleMs = this.idleMs;
    const inFlight = new Set<Promise<void>>();
    // Hears about new jobs. While it does not listen, the worker polls.
    let wakeups: RedisClient | undefined;
    let listening = false;
    let listenLater: NodeJS.Timeout | undefined;
    // Doubles on each failed SUBSCRIBE, so a lasting failure does not log often.
    let listenDelay = idleMs;
    const maxListenDelay = Math.max(idleMs, 60_000);
    // Jobs were added or ended while the worker looked, so look again.
    let jobsChanged = false;
    const onJobsChanged = () => {
      jobsChanged = true;
      wake?.();
    };

    // Redis can be connected without answering, so a worker that stops gives up
    // on the answer. The command can still happen in Redis. A claimed job is
    // then taken again when its lease ends.
    const answer = <T>(command: Promise<T>) =>
      new Promise<T>((resolve, reject) => {
        let timer: NodeJS.Timeout | undefined;
        const giveUpLater = () => {
          timer = setTimeout(
            () => reject(new NoAnswerError()),
            this.stopTimeoutMs,
          );
        };
        if (running) {
          onStop.add(giveUpLater);
        } else {
          giveUpLater();
        }
        void command.then(resolve, reject).finally(() => {
          clearTimeout(timer);
          onStop.delete(giveUpLater);
        });
      });

    const claim = (queue: string) => answer(this.claim(queue));

    const finish = async (
      raw: string,
      job: RedisJob,
      next?: RedisJob,
      failed?: boolean,
    ) => {
      try {
        await answer(this.finish(raw, job.queue, next, failed));
      } catch (error) {
        // Also a command timeout from `createRedis({ commandTimeoutMs })`.
        if (!(
          error instanceof NoAnswerError ||
          error instanceof TimeoutError ||
          error instanceof TimeoutReadError
        )) {
          throw error;
        }
        // Do not throw: a job that is done must not be retried as failed. It is
        // still reserved, so without the finish it runs again after its lease.
        logger.error(
          error,
          'Redis did not confirm that the job ended, it can run again',
          { jobName: job.jobName, jobId: job.jid },
        );
      }
    };

    const listen = () => {
      const connection = this.redis.duplicate();
      wakeups = connection;
      // Stays attached after stop(), so a late error is never unhandled.
      connection.on('error', (error: Error) => {
        if (wakeups === connection) {
          listening = false;
          logger.error(error, 'redis job wakeup connection error');
        }
      });
      // Ready again after a reconnect, also subscribed again. Jobs added in
      // between were not heard, so look for them.
      const onReady = () => {
        listening = wakeups === connection;
        onJobsChanged();
      };
      connection
        .connect()
        .then(() =>
          connection.subscribe(
            queues.map((queue) => this.key(queue, 'wakeup')),
            onJobsChanged,
          ),
        )
        .then(
          () => {
            listenDelay = idleMs;
            connection.on('ready', onReady);
            // Jobs added before SUBSCRIBE were not heard either.
            onReady();
          },
          (error: Error) => {
            if (wakeups !== connection) {
              return;
            }
            // For example an ACL without pub/sub, or a command timeout.
            logger.error(error, 'redis job worker polls, listens again later');
            unlisten();
            listenLater = setTimeout(listen, listenDelay);
            listenDelay = Math.min(listenDelay * 2, maxListenDelay);
          },
        );
    };

    const unlisten = () => {
      clearTimeout(listenLater);
      const connection = wakeups;
      wakeups = undefined;
      listening = false;
      connection?.destroy();
    };

    // Waits for `ms` or until a job is added, or for `until` when it is given.
    const wait = (ms: number, until?: Promise<unknown>) =>
      new Promise<void>((resolve) => {
        const timer = until ? undefined : setTimeout(resolve, ms);
        wake = () => {
          clearTimeout(timer);
          resolve();
        };
        void until?.then(wake);
      });

    const run = (claimed: { job: RedisJob; raw: string }) => {
      const job = processJob(claimed)
        .catch((error: unknown) => {
          logger.error(error as Error, 'redis job worker error');
        })
        .finally(() => {
          inFlight.delete(job);
          // A failed job is scheduled again, maybe before the next wakeup.
          onJobsChanged();
        });
      inFlight.add(job);
    };

    const processJob = async ({ job, raw }: { job: RedisJob; raw: string }) => {
      const registered = availableJobs.get(job.jobName);
      const timer = startTimer();
      if (typeof job.runAt === 'number') {
        recordJobLag(job.jobName, job.queue, (Date.now() - job.runAt) / 1000);
      }
      // Set once, so a finish that fails after the run does not count it twice.
      let outcome: JobOutcome | undefined;
      const record = (ended: JobOutcome) => {
        outcome = ended;
        recordJobRun(job.jobName, job.queue, ended, timer.getDuration());
      };
      const heartbeat = setInterval(() => {
        void this.redis
          .zAdd(
            this.key(job.queue, 'processing'),
            {
              score: Date.now() + this.leaseMs,
              value: raw,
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
        record('succeeded');
        await finish(raw, job);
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
        // Re-parse from raw so mutations to `job.args` during a failed run do
        // not corrupt the payload of subsequent retries.
        const originalJob = JSON.parse(raw) as RedisJob;
        const next = { ...originalJob, attempt: originalJob.attempt + 1 };
        const failed = next.attempt > (originalJob.retry ?? 25) || !registered;
        if (!outcome) {
          record(failed ? 'failed' : 'retried');
        }
        await finish(raw, originalJob, next, failed);
      } finally {
        clearInterval(heartbeat);
      }
    };

    return {
      async start() {
        if (running) {
          return;
        }
        if (loop) {
          await loop;
          /* v8 ignore next 3 -- @preserve */
          if (running) {
            return;
          }
        }
        running = true;
        logger.info('redis job worker started', { queues });
        listen();
        const runId = ++loopId;
        loop = (async () => {
          try {
            while (running) {
              if (inFlight.size >= concurrency) {
                await wait(0, Promise.race(inFlight));
                continue;
              }
              try {
                jobsChanged = false;
                let found = false;
                let nextAt = Infinity;
                for (let i = 0; i < queues.length && running; i++) {
                  const queue = queues[queueIndex++ % queues.length];
                  const claimed = await claim(queue);
                  if (typeof claimed === 'number') {
                    nextAt = Math.min(nextAt, claimed);
                  } else if (claimed) {
                    found = true;
                    run(claimed);
                    break;
                  }
                }
                if (!found && running && !jobsChanged) {
                  // +1: the job is due when its score is at most now.
                  const dueMs = nextAt - Date.now() + 1;
                  await wait(
                    Math.max(0, Math.min(listening ? idleMs : pollMs, dueMs)),
                  );
                }
              } catch (error) {
                logger.error(error as Error, 'redis job worker error');
                if (running) {
                  await wait(pollMs);
                }
              }
            }
            await Promise.all(inFlight);
          } finally {
            /* v8 ignore next 3 -- @preserve */
            if (loopId === runId) {
              loop = undefined;
            }
          }
        })();
      },
      async stop() {
        running = false;
        unlisten();
        wake?.();
        onStop.forEach((giveUpLater) => giveUpLater());
        onStop.clear();
        await loop;
      },
    };
  }
}
