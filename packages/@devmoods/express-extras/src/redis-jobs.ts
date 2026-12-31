import { randomUUID } from 'node:crypto';
import * as diagnosticsChannel from 'node:diagnostics_channel';

import { config } from '@devmoods/config';
import { startTimer } from '@devmoods/observability';

import {
  JOB_ID_CONTEXT_KEY,
  requestContext,
  setRequestContext,
} from './context.js';
import {
  checkFailedJobsLimit,
  type EnqueueTraceStep,
  type FailedJob,
  type Job,
  type JobBackend,
  type JobClaimTrace,
  jobErrorText,
  type JobsTraceState,
  type JobSubmission,
  type JobWorkerOptions,
  type JobWorkerTraceState,
  type JobWorkerTraceStep,
  PermanentJobError,
  recordJobLag,
  recordJobRun,
  type ListFailedJobsOptions,
  type RetryFailedJobsOptions,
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
  /** The error of the last failed run. */
  lastError?: string;
}

// How many failed jobs one ZSCAN asks for, and one script moves.
const scanCount = 100;

// One atomic claim for all queues of a worker. KEYS has four keys for each queue,
// in the order to look. For each queue, it moves due or abandoned jobs to the
// ready set, then reserves the highest priority job with a per-claim lock id. It
// stops at the first queue with a job, and returns the index of that queue and
// the job. A worker renews its reservation while it runs. Without a job, it
// returns when the next scheduled job or lease is due.
const claimScript = defineLuaScript(`
local nextAt = nil
for k = 1, #KEYS, 4 do
  local ready, scheduled = KEYS[k], KEYS[k + 1]
  local processing, locks = KEYS[k + 2], KEYS[k + 3]
  for _, source in ipairs({scheduled, processing}) do
    local due = redis.call('ZRANGEBYSCORE', source, '-inf', ARGV[1], 'LIMIT', 0, 100)
    for _, job in ipairs(due) do
      if redis.call('ZREM', source, job) == 1 then
        if source == processing then
          redis.call('HDEL', locks, job)
        end
        redis.call('ZADD', ready, tonumber(cjson.decode(job).priority) or 0, job)
      end
    end
  end
  local claimed = redis.call('ZPOPMAX', ready, 1)
  if #claimed > 0 then
    redis.call('ZADD', processing, ARGV[2], claimed[1])
    redis.call('HSET', locks, claimed[1], ARGV[3])
    return {(k - 1) / 4, claimed[1]}
  end
  for _, source in ipairs({scheduled, processing}) do
    local first = redis.call('ZRANGE', source, 0, 0, 'WITHSCORES')
    if #first > 0 and (nextAt == nil or tonumber(first[2]) < nextAt) then
      nextAt = tonumber(first[2])
    end
  end
end
return nextAt
`);

// Extends a reservation only while this claim still owns it.
const renewScript = defineLuaScript(`
if redis.call('HGET', KEYS[2], ARGV[1]) ~= ARGV[3] then
  return 0
end
if not redis.call('ZSCORE', KEYS[1], ARGV[1]) then
  redis.call('HDEL', KEYS[2], ARGV[1])
  return 0
end
redis.call('ZADD', KEYS[1], 'XX', ARGV[2], ARGV[1])
return 1
`);

// Ends a reservation only while this claim still owns it. KEYS[4], when given,
// is the key of a job that is done or failed: it frees the key for the next job.
const finishScript = defineLuaScript(`
if redis.call('HGET', KEYS[3], ARGV[1]) ~= ARGV[4] then
  return 0
end
redis.call('HDEL', KEYS[3], ARGV[1])
if redis.call('ZREM', KEYS[1], ARGV[1]) == 1 then
  if ARGV[2] ~= '' then
    redis.call('ZADD', KEYS[2], ARGV[3], ARGV[2])
  end
  if KEYS[4] then
    redis.call('DEL', KEYS[4])
  end
  return 1
end
return 0
`);

// Adds a job with a key, unless a job with the same key waits or runs.
const enqueueKeyScript = defineLuaScript(`
if not redis.call('SET', KEYS[2], ARGV[3], 'NX') then
  return 0
end
redis.call('ZADD', KEYS[1], ARGV[1], ARGV[2])
return 1
`);

// Moves failed jobs to the ready set. ARGV has the failed payload, the new
// payload, its priority and the index in KEYS of its key (0: no key), for each
// job. A job that is no longer failed, for example because it was retried at
// the same time, is left alone. So is a job whose key another job holds.
const retryScript = defineLuaScript(`
local moved = 0
for i = 1, #ARGV, 4 do
  local key = tonumber(ARGV[i + 3])
  if redis.call('ZSCORE', KEYS[1], ARGV[i]) and (key == 0 or
      redis.call('SET', KEYS[key], cjson.decode(ARGV[i + 1]).jid, 'NX')) then
    redis.call('ZREM', KEYS[1], ARGV[i])
    redis.call('ZADD', KEYS[2], ARGV[i + 2], ARGV[i + 1])
    moved = moved + 1
  end
end
return moved
`);

const globEscape = (text: string) => text.replaceAll(/[*?[\]\\]/g, '\\$&');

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

/**
 * Each step of `RedisJobBackend` and its workers, for tests that check runs
 * of the code against the model in `specs/jobs/redis_jobs.qnt`. The events
 * are only published while the channel has a subscriber.
 *
 * @internal The events follow the model, and can change in any version.
 */
export const redisJobsTraceChannel = diagnosticsChannel.channel(
  'devmoods:express-extras:redis-jobs',
);

/** One step of the model. A step of a command is published when it is done. */
export type RedisJobsTraceStep =
  | JobWorkerTraceStep
  | EnqueueTraceStep
  | {
      /** A PUBLISH of a wakeup returned. */
      step: 'publish';
      queue: string;
    }
  | {
      /** The script of `retry()`: the jobs it got, and how many it moved. */
      step: 'retryFailed';
      queue: string;
      jobs: string[];
      moved: number;
    }
  | {
      step: 'deleteFailed';
      queue: string;
      /** Without `before`: all failed jobs. */
      all: boolean;
      count: number;
    }
  | {
      /** A claim returned. `job` is null when it took none. */
      step: 'claimed';
      worker: number;
      job: JobClaimTrace | null;
      /** Without a job: it calls `wait()`. */
      sleeps: boolean;
      /** Without a job: a job is due now, so the timer fires at once. */
      now: boolean;
    };

export type RedisJobsTraceEvent = RedisJobsTraceStep & {
  /** The backend object. */
  source: object;
  /** The workers just before the step. */
  state: JobsTraceState;
};

class NoAnswerError extends Error {
  constructor() {
    super('Redis did not answer before the worker stopped');
  }
}

/** Persistent, at least once job processing using Redis sorted sets. */
export class RedisJobBackend implements JobBackend {
  private redis: RedisClient;
  private options: RedisJobBackendOptions;
  /** The state of each worker in the trace. */
  private traceWorkers = new Set<() => JobWorkerTraceState>();
  private workerCount = 0;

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

  private trace(step: RedisJobsTraceStep) {
    if (!redisJobsTraceChannel.hasSubscribers) {
      return;
    }
    const event: RedisJobsTraceEvent = {
      ...step,
      source: this,
      state: { workers: [...this.traceWorkers].map((state) => state()) },
    };
    redisJobsTraceChannel.publish(event);
  }

  private get keyPrefix() {
    return this.options.keyPrefix ?? `${config.REDIS_KEY_PREFIX}jobs:`;
  }

  private key(queue: string, state: string) {
    return `${this.keyPrefix}${queue}:${state}`;
  }

  /** Held while the job with this id and a key waits or runs. */
  private jobKey(jid: string) {
    return `${this.keyPrefix}key:${jid}`;
  }

  /** `queue`, or else the queues that have failed jobs. */
  private async failedQueues(queue: string | undefined) {
    if (queue !== undefined) {
      return [queue];
    }
    const prefix = this.keyPrefix;
    const queues = new Set<string>();

    for await (const keys of this.redis.scanIterator({
      MATCH: `${globEscape(prefix)}*:failed`,
      TYPE: 'zset',
      COUNT: 1000,
    })) {
      for (const key of keys) {
        queues.add(key.slice(prefix.length, -':failed'.length));
      }
    }
    return [...queues].sort();
  }

  async listFailedJobs({
    queue,
    limit = 100,
  }: ListFailedJobsOptions = {}): Promise<FailedJob[]> {
    checkFailedJobsLimit(limit);
    const jobs: FailedJob[] = [];

    for (const name of await this.failedQueues(queue)) {
      const failed = await this.redis.zRangeWithScores(
        this.key(name, 'failed'),
        0,
        limit - 1,
        { REV: true },
      );

      for (const { value, score } of failed) {
        const job = JSON.parse(value) as RedisJob;
        jobs.push({
          id: job.jid,
          jobName: job.jobName,
          queue: name,
          args: job.args,
          attempts: job.attempt,
          failedAt: new Date(score),
          lastError: job.lastError ?? null,
        });
      }
    }
    return jobs
      .sort((a, b) => b.failedAt.getTime() - a.failedAt.getTime())
      .slice(0, limit);
  }

  async retryFailedJob(id: string) {
    for (const queue of await this.failedQueues(undefined)) {
      if ((await this.retry(queue, (job) => job.jid === id, true)) > 0) {
        return true;
      }
    }
    return false;
  }

  async retryFailedJobs({ queue, jobName }: RetryFailedJobsOptions = {}) {
    let retried = 0;

    for (const name of await this.failedQueues(queue)) {
      retried += await this.retry(
        name,
        (job) => jobName === undefined || job.jobName === jobName,
      );
    }
    return retried;
  }

  async deleteFailedJobs({ before }: { before?: Date } = {}) {
    const until = (before ?? new Date()).getTime();
    let deleted = 0;

    for (const queue of await this.failedQueues(undefined)) {
      const count = await this.redis.zRemRangeByScore(
        this.key(queue, 'failed'),
        '-inf',
        `(${until}`,
      );
      this.trace({
        step: 'deleteFailed',
        queue,
        all: before === undefined,
        count,
      });
      deleted += count;
    }
    return deleted;
  }

  /**
   * Moves the failed jobs of `queue` that `matches` to the ready set, with all
   * their retries, and wakes the workers. Returns how many it moved.
   */
  private async retry(
    queue: string,
    matches: (job: RedisJob) => boolean,
    one = false,
  ) {
    const failedKey = this.key(queue, 'failed');
    let retried = 0;

    for await (const members of this.redis.zScanIterator(failedKey, {
      COUNT: scanCount,
    })) {
      const keys = [failedKey, this.key(queue, 'ready')];
      const moves: string[] = [];
      const ids: string[] = [];

      for (const { value } of members) {
        const job = JSON.parse(value) as RedisJob;
        if (matches(job)) {
          ids.push(job.jid);
          // The key was freed when the job failed: it takes it again.
          if (job.key !== undefined) {
            keys.push(this.jobKey(job.jid));
          }
          moves.push(
            value,
            // Due now, so its lag counts from the retry.
            JSON.stringify({ ...job, attempt: 0, runAt: Date.now() }),
            String(job.priority ?? 0),
            String(job.key === undefined ? 0 : keys.length),
          );
        }
      }
      if (moves.length > 0) {
        const moved = Number(
          await runLuaScript(this.redis, retryScript, {
            keys,
            arguments: moves,
          }),
        );
        this.trace({ step: 'retryFailed', queue, jobs: ids, moved });
        retried += moved;
      }
      if (one && retried > 0) {
        break;
      }
    }
    if (retried > 0) {
      await this.redis.publish(this.key(queue, 'wakeup'), '').then(
        () => this.trace({ step: 'publish', queue }),
        (error: Error) => {
          this.trace({ step: 'outOfModel', reason: 'a PUBLISH failed' });
          logger.error(error, 'could not wake up redis job workers', { queue });
        },
      );
    }
    return retried;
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
    const set = this.key(job.queue, scheduled ? 'scheduled' : 'ready');
    const score = scheduled ? at : (job.priority ?? 0);
    // Wakes idle workers, also for a scheduled job, so they wait for it.
    // Without the wakeup, a worker still finds the job within `idleMs`, so it
    // does not fail here.
    const wakeUp = () =>
      this.redis.publish(this.key(job.queue, 'wakeup'), '').then(
        () => this.trace({ step: 'publish', queue: job.queue }),
        (error: Error) => {
          this.trace({ step: 'outOfModel', reason: 'a PUBLISH failed' });
          logger.error(error, 'could not wake up redis job workers', {
            jobName: job.jobName,
            jobId: job.jid,
          });
        },
      );

    const traceEnqueue = (added: boolean) =>
      this.trace({
        step: 'enqueue',
        job: job.jid,
        keyed: job.key !== undefined,
        scheduled,
        queue: job.queue,
        jobName: job.jobName,
        retry: job.retry ?? 25,
        added,
      });
    if (job.key === undefined) {
      // Sent in the same tick, so it reaches Redis after the ZADD.
      await Promise.all([
        this.redis
          .zAdd(set, { score, value: payload })
          .then(() => traceEnqueue(true)),
        wakeUp(),
      ]);
      return true;
    }
    // Not in the same tick: when Redis does not have the script, the EVAL
    // that adds the job comes after a wakeup sent with the EVALSHA, and a
    // worker that wakes up then finds nothing.
    const added = await runLuaScript(this.redis, enqueueKeyScript, {
      keys: [set, this.jobKey(job.jid)],
      arguments: [String(score), payload, job.jid],
    });
    traceEnqueue(added === 1);
    // 0: a job with the same key waits or runs.
    if (added !== 1) {
      return false;
    }
    await wakeUp();
    return true;
  }

  /**
   * Takes a job from the first of `queues` that has one that is due. Returns it,
   * or when the next job is due (null: no jobs).
   */
  private async claim(queues: string[]): Promise<
    | {
        /** The index in `queues` of the queue it came from. */
        queueIndex: number;
        job: RedisJob;
        raw: string;
        lockId: string;
        /** The time the claim used, and when its lease ends. */
        now: number;
        leaseEnds: number;
      }
    | number
    | null
  > {
    const now = Date.now();
    const leaseEnds = now + this.leaseMs;
    const lockId = randomUUID();
    const value = (await runLuaScript(this.redis, claimScript, {
      keys: queues.flatMap((queue) => [
        this.key(queue, 'ready'),
        this.key(queue, 'scheduled'),
        this.key(queue, 'processing'),
        this.key(queue, 'locks'),
      ]),
      arguments: [String(now), String(leaseEnds), lockId],
    })) as [queueIndex: number, raw: string] | number | null;

    if (!Array.isArray(value)) {
      return value;
    }
    const [queueIndex, raw] = value;
    const job = JSON.parse(raw) as RedisJob;
    return { queueIndex, job, raw, lockId, now, leaseEnds };
  }

  /** Renews the lease until `leaseEnds`. */
  private async renew(
    queue: string,
    raw: string,
    lockId: string,
    leaseEnds: number,
  ) {
    const result = await runLuaScript(this.redis, renewScript, {
      keys: [this.key(queue, 'processing'), this.key(queue, 'locks')],
      arguments: [raw, String(leaseEnds), lockId],
    });
    return result === 1;
  }

  private async finish(
    raw: string,
    job: RedisJob,
    lockId: string,
    next?: RedisJob,
    failed = false,
  ) {
    const { queue } = job;
    const score = next
      ? failed
        ? Date.now()
        : Date.now() + Math.min(60_000, 1000 * 2 ** (next.attempt - 1))
      : 0;
    const nextValue = next
      ? JSON.stringify(failed ? next : { ...next, runAt: score })
      : '';
    const keys = [
      this.key(queue, 'processing'),
      this.key(queue, failed ? 'failed' : 'scheduled'),
      this.key(queue, 'locks'),
    ];
    // A job that runs again keeps its key.
    if (job.key !== undefined && (!next || failed)) {
      keys.push(this.jobKey(job.jid));
    }
    const result = await runLuaScript(this.redis, finishScript, {
      keys,
      arguments: [raw, nextValue, String(score), lockId],
    });
    return result === 1;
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
    // The queues in the order the next claim looks in them.
    let claimOrder = queues;
    /** The next claim starts after the queue at `index` in `claimOrder`. */
    const startAfter = (index: number) => {
      claimOrder = [
        ...claimOrder.slice(index + 1),
        ...claimOrder.slice(0, index + 1),
      ];
    };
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

    // For the trace: what the loop does, and the runs, numbered.
    const worker = this.workerCount++;
    let phase: JobWorkerTraceState['phase'] = 'loop';
    let timerKind: JobWorkerTraceState['timer'] = 'none';
    let runCount = 0;
    const traceState = (): JobWorkerTraceState => ({
      worker,
      running,
      phase,
      timer: timerKind,
      jobsChanged,
      listening,
      inFlight: inFlight.size,
    });

    const trace = (step: RedisJobsTraceStep) => this.trace(step);
    const { traceWorkers } = this;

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

    const claim = () => answer(this.claim(claimOrder));

    const finish = async (
      raw: string,
      job: RedisJob,
      lockId: string,
      next?: RedisJob,
      failed?: boolean,
    ) => {
      try {
        return await answer(this.finish(raw, job, lockId, next, failed));
      } catch (error) {
        // Any error, also a timeout or a lost connection: Redis may or may not
        // have run it. Do not throw: a job that is done must not be finished
        // again as failed. Without the finish, it is still reserved, and runs
        // again after its lease, like in PostgresJobBackend.
        logger.error(
          error as Error,
          'Redis did not confirm that the job ended, it can run again',
          { jobName: job.jobName, jobId: job.jid },
        );
        return undefined;
      }
    };

    const listen = () => {
      const connection = this.redis.duplicate();
      wakeups = connection;
      // Stays attached after stop(), so a late error is never unhandled.
      connection.on('error', (error: Error) => {
        if (wakeups === connection) {
          trace({ step: 'listenFails', worker });
          const wasListening = listening;
          listening = false;
          logger.error(error, 'redis job wakeup connection error');
          // An idle worker waits up to idleMs for a wakeup that can not come
          // now, so it looks again, and then polls until it is ready again.
          if (wasListening) {
            wake?.();
          }
        }
      });
      // Ready again after a reconnect, also subscribed again. Jobs added in
      // between were not heard, so look for them.
      const onReady = () => {
        trace({ step: 'listenUp', worker });
        listening = wakeups === connection;
        onJobsChanged();
      };
      connection
        .connect()
        .then(() =>
          connection.subscribe(
            queues.map((queue) => this.key(queue, 'wakeup')),
            () => {
              trace({ step: 'deliver', worker });
              onJobsChanged();
            },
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

    // How long wait() waits: until the timer of its kind, or a job is due.
    const timeout = (kind: 'idle' | 'poll', dueMs: number) =>
      Math.max(0, Math.min(kind === 'idle' ? idleMs : pollMs, dueMs));

    // Waits for `ms` or until a job is added, or for `until` when it is given.
    const wait = (
      ms: number,
      kind: JobWorkerTraceState['timer'],
      until?: Promise<unknown>,
    ) =>
      new Promise<void>((resolve) => {
        phase = 'sleep';
        timerKind = kind;
        let settled = false;
        // `until` can settle after the next wait() started.
        const done = () => {
          if (settled) {
            return;
          }
          settled = true;
          phase = 'loop';
          timerKind = 'none';
          wake = undefined;
          resolve();
        };
        const timer = until
          ? undefined
          : setTimeout(() => {
              trace({ step: 'timerFires', worker });
              done();
            }, ms);
        wake = () => {
          clearTimeout(timer);
          done();
        };
        void until?.then(wake);
      });

    const run = (
      claimed: { job: RedisJob; raw: string; lockId: string },
      number: number,
    ) => {
      let finished: boolean | undefined;
      const job = processJob(claimed, number)
        .then((result) => {
          finished = result;
        })
        // processJob() handles the errors of the job and of Redis. This is in
        // case it has a bug: a rejection here would stop the process.
        .catch((error: unknown) => {
          logger.error(error as Error, 'redis job worker error', {
            jobName: claimed.job.jobName,
            jobId: claimed.job.jid,
          });
        })
        .finally(() => {
          trace({
            step: 'finish',
            worker,
            run: number,
            outcome: finished === undefined ? 'error' : 'ok',
            applied: finished === true,
          });
          inFlight.delete(job);
          // A failed job is scheduled again, maybe before the next wakeup.
          onJobsChanged();
        });
      inFlight.add(job);
    };

    /**
     * Runs the job, and ends it. Returns whether the end held the lease, or
     * undefined when Redis did not answer.
     */
    const processJob = async (
      {
        job,
        raw,
        lockId,
      }: {
        job: RedisJob;
        raw: string;
        lockId: string;
      },
      number: number,
    ) => {
      const registered = availableJobs.get(job.jobName);
      const timer = startTimer();
      const log = { jobName: job.jobName, jobId: job.jid };
      if (typeof job.runAt === 'number') {
        recordJobLag(job.jobName, job.queue, (Date.now() - job.runAt) / 1000);
      }
      let reservationLost = false;
      const warnReservationLost = () => {
        if (reservationLost) {
          return;
        }
        reservationLost = true;
        clearInterval(heartbeat);
        logger.warn('job lost its reservation, it can run twice', log);
      };
      const heartbeat = setInterval(() => {
        const leaseEnds = Date.now() + this.leaseMs;
        this.renew(job.queue, raw, lockId, leaseEnds).then(
          (renewed) => {
            trace({
              step: 'heartbeat',
              worker,
              run: number,
              renewed,
              leaseEnds,
            });
            if (!renewed) {
              warnReservationLost();
            }
          },
          (error: Error) => logger.error(error),
        );
      }, this.leaseMs / 3);
      let jobError: unknown;
      let succeeded = false;
      try {
        if (!registered) {
          throw new Error(`Unknown job: ${job.jobName}`);
        }
        logger.info('job started', log);
        await requestContext.run(new Map(), async () => {
          setRequestContext(JOB_ID_CONTEXT_KEY, job.jid);
          await registered.execute(job.args, jobContext ?? {});
        });
        succeeded = true;
      } catch (error) {
        jobError = error;
        logger.error(error as Error, 'job failed', log);
      } finally {
        clearInterval(heartbeat);
      }
      const permanent = jobError instanceof PermanentJobError;
      trace({
        step: 'jobReturns',
        worker,
        run: number,
        threw: !succeeded,
        permanent,
      });
      if (succeeded) {
        recordJobRun(job.jobName, job.queue, 'succeeded', timer.getDuration());
        const finished = await finish(raw, job, lockId);
        if (finished === false) {
          warnReservationLost();
        } else if (finished) {
          // Like PostgresJobBackend: only when Redis confirmed it.
          logger.info('job succeeded', {
            ...log,
            duration: timer.getDuration(),
          });
        }
        return finished;
      }
      // Re-parse from raw so mutations to `job.args` during a failed run do
      // not corrupt the payload of subsequent retries.
      const originalJob = JSON.parse(raw) as RedisJob;
      const next = {
        ...originalJob,
        attempt: originalJob.attempt + 1,
        lastError: jobErrorText(jobError),
      };
      const failed =
        !registered || permanent || next.attempt > (originalJob.retry ?? 25);
      recordJobRun(
        job.jobName,
        job.queue,
        failed ? 'failed' : 'retried',
        timer.getDuration(),
      );
      const finished = await finish(raw, originalJob, lockId, next, failed);
      if (finished === false) {
        warnReservationLost();
      }
      return finished;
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
        trace({ step: 'start', worker, queues, concurrency });
        traceWorkers.add(traceState);
        logger.info('redis job worker started', { queues });
        listen();
        const runId = ++loopId;
        loop = (async () => {
          try {
            while (running) {
              if (inFlight.size >= concurrency) {
                trace({ step: 'full', worker });
                await wait(0, 'none', Promise.race(inFlight));
                continue;
              }
              try {
                trace({ step: 'claimStart', worker });
                jobsChanged = false;
                const claimed = await claim();

                if (claimed !== null && typeof claimed === 'object') {
                  // Takes turns, so a busy queue does not hold back the others.
                  startAfter(claimed.queueIndex);
                  const number = runCount++;
                  trace({
                    step: 'claimed',
                    worker,
                    job: {
                      run: number,
                      job: claimed.job.jid,
                      attempts: claimed.job.attempt,
                      registered: availableJobs.has(claimed.job.jobName),
                      claimedAt: claimed.now,
                      leaseEnds: claimed.leaseEnds,
                    },
                    sleeps: false,
                    now: false,
                  });
                  run(claimed, number);
                  continue;
                }
                // +1: the job is due when its score is at most now.
                const dueMs = (claimed ?? Infinity) - Date.now() + 1;
                const kind = listening ? 'idle' : 'poll';
                const ms = timeout(kind, dueMs);
                const sleeps = running && !jobsChanged;
                trace({
                  step: 'claimed',
                  worker,
                  job: null,
                  sleeps,
                  now: ms === 0,
                });
                if (sleeps) {
                  await wait(ms, kind);
                }
              } catch (error) {
                trace({ step: 'loopFails', worker });
                // One queue can fail each time, like with a key of another
                // type. Start at the next one, so the others get their turn.
                startAfter(0);
                logger.error(error as Error, 'redis job worker error');
                if (running) {
                  await wait(timeout('poll', Infinity), 'poll');
                }
              }
            }
            await Promise.all(inFlight);
          } finally {
            /* v8 ignore next 4 -- @preserve */
            if (loopId === runId) {
              loop = undefined;
              traceWorkers.delete(traceState);
            }
          }
        })();
      },
      async stop() {
        trace({ step: 'stop', worker });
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
