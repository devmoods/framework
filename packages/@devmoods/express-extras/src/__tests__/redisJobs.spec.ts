import { randomUUID } from 'node:crypto';
import * as diagnosticsChannel from 'node:diagnostics_channel';
import { type AddressInfo, createServer, type Socket } from 'node:net';

import { config } from '@devmoods/config';
import { metrics } from '@devmoods/observability';
import { TimeoutError, TimeoutReadError } from 'redis';

import { jobsOutOfModel } from './jobsOutOfModel.js';
import { checkPermanentJobError } from './permanentJobError.js';

import { useJobId } from '../context.js';
import { createJobWorker, createJobs } from '../jobs.js';
import { getLogger } from '../logger.js';
import {
  RedisJobBackend,
  type RedisJobsTraceEvent,
  redisJobsTraceChannel,
} from '../redis-jobs.js';
import { createRedis } from '../redis.js';

const redis = createRedis();
const prefix = `test:jobs:${randomUUID()}:`;
const backend = new RedisJobBackend(redis, { keyPrefix: prefix });

beforeAll(async () => {
  await redis.connect();
});

afterAll(async () => {
  const keys = await redis.keys(`${prefix}*`);
  if (keys.length) {
    await redis.del(keys);
  }
  await redis.close();
});

test('Redis jobs honor queues, priority, schedule, context and job ids', async () => {
  const received: string[] = [];
  const ids: string[] = [];
  const jobs = createJobs<'one' | 'two', { source: string }>({
    queues: ['one', 'two'],
    backend,
  });
  const low = jobs.job({ priority: 0 }, async function low() {
    received.push('low');
    // oxlint-disable-next-line eslint-plugin-react-hooks/rules-of-hooks
    ids.push(useJobId()!);
  });
  const high = jobs.job({ priority: 10 }, async function high(_args, context) {
    received.push(context.source);
    // oxlint-disable-next-line eslint-plugin-react-hooks/rules-of-hooks
    ids.push(useJobId()!);
  });
  const later = jobs.job(
    { queue: 'two', at: new Date(Date.now() + 300) },
    async function later() {
      received.push('later');
    },
  );

  const lowId = await low.delay();
  const highId = await high.delay();
  await later.delay();
  const worker = createJobWorker({
    backend: jobs.backend,
    queues: jobs.queues,
    jobs: [low, high, later],
    jobContext: { source: 'high' },
  });
  try {
    await worker.start();
    await vi.waitFor(() => expect(received).toEqual(['high', 'low', 'later']));

    expect(ids).toEqual([highId, lowId]);
  } finally {
    await worker.stop();
  }
});

test('Redis jobs take queue, priority and schedule from delay()', async () => {
  const received: string[] = [];
  const jobs = createJobs<'one' | 'two', object>({
    queues: ['one', 'two'],
    backend,
  });
  const task = jobs.job({ priority: 5 }, async function task(name: string) {
    received.push(name);
  });

  await task.delay('later', { at: new Date(Date.now() + 300), queue: 'two' });
  await task.delay('low', { priority: 1 });
  await task.delay('high');
  const worker = createJobWorker({
    backend: jobs.backend,
    queues: jobs.queues,
    jobs: [task],
  });
  try {
    await worker.start();
    await vi.waitFor(() => expect(received).toEqual(['high', 'low', 'later']));
  } finally {
    await worker.stop();
  }
});

describe('a Redis worker with more than one queue', () => {
  /** Adds jobs. Returns a worker, and the names of the jobs it ran, in order. */
  async function addJobs(queues: string[], added: [string, string, Date?][]) {
    const received: string[] = [];
    const jobs = createJobs({ queues, backend });
    const task = jobs.job(async function task(name: string) {
      received.push(name);
    });

    for (const [queue, name, at] of added) {
      await task.delay(name, { queue, at });
    }

    return { received, worker: backend.createWorker({ queues, jobs: [task] }) };
  }

  test('takes turns between the queues that have jobs', async () => {
    const { received, worker } = await addJobs(
      ['turn-a', 'turn-b', 'turn-c', 'turn-d'],
      [
        ['turn-a', 'a'],
        ['turn-a', 'a'],
        ['turn-a', 'a'],
        ['turn-b', 'b'],
        ['turn-d', 'd'],
        ['turn-d', 'd'],
      ],
    );
    try {
      await worker.start();
      await vi.waitFor(() => expect(received).toHaveLength(6));

      expect(received).toEqual(['a', 'b', 'd', 'a', 'd', 'a']);
    } finally {
      await worker.stop();
    }
  });

  test.each(['due-a', 'due-c'])(
    'waits for the first job that is due, in %s',
    async (first) => {
      const prefixed = (queue: string) => `${first}:${queue}`;
      const queues = ['due-a', 'due-b', 'due-c'].map(prefixed);
      const last = first === 'due-a' ? 'due-c' : 'due-a';
      const { received, worker } = await addJobs(queues, [
        [prefixed(first), 'soon', new Date(Date.now() + 200)],
        [prefixed(last), 'later', new Date(Date.now() + 60_000)],
      ]);

      try {
        await worker.start();
        // Less than idleMs, when it would look again anyway.
        await vi.waitFor(() => expect(received).toEqual(['soon']), 2000);
      } finally {
        await worker.stop();
      }
    },
  );

  test('runs the jobs of the other queues when one queue fails', async () => {
    const logError = vi
      .spyOn(getLogger('redis-jobs'), 'error')
      .mockImplementation(() => {});
    await redis.set(`${prefix}broken-b:ready`, 'not a sorted set');
    const { received, worker } = await addJobs(
      ['broken-a', 'broken-b', 'broken-c'],
      [
        ['broken-a', 'a1'],
        ['broken-a', 'a2'],
        ['broken-c', 'c1'],
        ['broken-c', 'c2'],
      ],
    );
    try {
      await worker.start();
      await vi.waitFor(() =>
        expect(received.toSorted()).toEqual(['a1', 'a2', 'c1', 'c2']),
      );

      expect(logError).toHaveBeenCalledWith(
        expect.objectContaining({
          message: expect.stringContaining('WRONGTYPE'),
        }),
        'redis job worker error',
      );
    } finally {
      await worker.stop();
    }
  });

  test('looks in all queues with one script', async () => {
    const queues = ['calls-a', 'calls-b', 'calls-c', 'calls-d'];
    const jobs = createJobs({ queues, backend });
    const evalSpy = vi.spyOn(redis, 'evalSha');
    const callsAtStart: number[] = [];
    const task = jobs.job({ queue: 'calls-c' }, async function task() {
      callsAtStart.push(evalSpy.mock.calls.length);
    });
    await task.delay();
    await task.delay();
    await task.delay();

    const worker = backend.createWorker({ queues, jobs: [task] });
    try {
      await worker.start();
      await vi.waitFor(() => expect(callsAtStart).toHaveLength(3));

      // One claim for each job, and one finish for each job before it.
      expect(callsAtStart).toEqual([1, 3, 5]);
    } finally {
      await worker.stop();
      evalSpy.mockRestore();
    }
  });
});

test('Redis skips automatic retries for PermanentJobError', async () => {
  await checkPermanentJobError(backend);
});

test('Redis worker retries failures and recovers an expired reservation', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const jobs = createJobs({ queues: ['retry'], backend });
  let calls = 0;
  const flaky = jobs.job({ retry: 1 }, async function flaky() {
    calls++;
    if (calls === 1) {
      throw new Error('try again');
    }
  });
  const jid = await flaky.delay();
  const readyKey = `${prefix}retry:ready`;
  const processingKey = `${prefix}retry:processing`;
  jobsOutOfModel(backend, 'a job moved by hand');
  const [payload] = await redis.zRange(readyKey, 0, -1);
  await redis.zRem(readyKey, payload);
  await redis.zAdd(processingKey, { score: Date.now() - 1, value: payload });

  const worker = createJobWorker({
    backend,
    queues: ['retry'],
    jobs: [flaky],
  });
  try {
    await worker.start();
    await vi.waitFor(() => expect(calls).toBe(2), { timeout: 3000 });

    expect(await redis.zCard(processingKey)).toBe(0);
    expect(jid).toBeTruthy();
  } finally {
    await worker.stop();
  }
});

test('Redis backend rejects invalid options and retains exhausted jobs', async () => {
  await expect(
    backend.enqueue({
      jid: 'invalid',
      jobName: 'x',
      args: null,
      queue: 'invalid',
      at: 'not a date',
    }),
  ).rejects.toThrow('Invalid job schedule');
  await expect(
    backend.enqueue({
      jid: 'invalid',
      jobName: 'x',
      args: null,
      queue: 'invalid',
      priority: NaN,
    }),
  ).rejects.toThrow('Invalid job priority');
  await expect(
    backend.enqueue({
      jid: 'invalid',
      jobName: 'x',
      args: null,
      queue: 'invalid',
      retry: -1,
    }),
  ).rejects.toThrow('Invalid job retry count');

  vi.spyOn(console, 'error').mockImplementation(() => {});
  const jobs = createJobs({ queues: ['failed'], backend });
  const alwaysFails = jobs.job({ retry: 0 }, async function alwaysFails() {
    throw new Error('failed');
  });
  await alwaysFails.delay();
  const worker = createJobWorker({
    backend,
    queues: ['failed'],
    jobs: [alwaysFails],
  });
  try {
    await worker.start();
    await vi.waitFor(async () => {
      expect(await redis.zCard(`${prefix}failed:failed`)).toBe(1);
    });
  } finally {
    await worker.stop();
  }
});

test('Redis worker handles missing jobs, repeated starts and transient Redis failures', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  await backend.enqueue({
    jid: 'missing',
    jobName: 'missing',
    args: null,
    queue: 'missing',
  });
  const missingWorker = createJobWorker({
    backend,
    queues: ['missing'],
    jobs: [null],
  });
  try {
    await missingWorker.start();
    await missingWorker.start();
    await vi.waitFor(async () => {
      expect(await redis.zCard(`${prefix}missing:failed`)).toBe(1);
    });
  } finally {
    await missingWorker.stop();
  }

  const jobs = createJobs({ queues: ['transient'], backend });
  const worked = vi.fn();
  const task = jobs.job(async function task() {
    worked();
  });
  await task.delay();
  const evalSpy = vi
    .spyOn(redis, 'evalSha')
    .mockRejectedValueOnce(new Error('transient'));
  const worker = createJobWorker({
    backend,
    queues: ['transient'],
    jobs: [task],
  });
  try {
    await worker.start();
    await vi.waitFor(() => expect(worked).toHaveBeenCalledOnce());
  } finally {
    await worker.stop();
    evalSpy.mockRestore();
  }
});

test('Redis worker renews its reservation during a long job', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const logError = vi.spyOn(getLogger('redis-jobs'), 'error');
  const shortLeaseBackend = new RedisJobBackend(redis, {
    keyPrefix: prefix,
    leaseMs: 60,
  });
  const jobs = createJobs({
    queues: ['heartbeat'],
    backend: shortLeaseBackend,
  });
  const evalSpy = vi.spyOn(redis, 'evalSha');
  let initialScore: number | null = null;
  let renewedScore: number | null = null;
  const task = jobs.job(async function heartbeat() {
    const processingKey = `${prefix}heartbeat:processing`;
    const [payload] = await redis.zRange(processingKey, 0, -1);
    initialScore = await redis.zScore(processingKey, payload);
    evalSpy.mockRejectedValueOnce(new Error('heartbeat failure'));
    await new Promise((resolve) => setTimeout(resolve, 120));
    renewedScore = await redis.zScore(processingKey, payload);
  });
  await task.delay();
  const worker = createJobWorker({
    backend: shortLeaseBackend,
    queues: ['heartbeat'],
    jobs: [task],
  });
  try {
    await worker.start();
    await vi.waitFor(async () => {
      expect(await redis.zCard(`${prefix}heartbeat:processing`)).toBe(0);
    });

    expect(await redis.exists(`${prefix}heartbeat:locks`)).toBe(0);
    expect(logError).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'heartbeat failure' }),
    );
    expect(renewedScore).toBeGreaterThan(initialScore!);
  } finally {
    await worker.stop();
    evalSpy.mockRestore();
  }
});

test('Redis backend uses the configured key prefix by default', async () => {
  const defaultBackend = new RedisJobBackend(redis);
  const queue = `test-${randomUUID()}`;
  const key = `${config.REDIS_KEY_PREFIX}jobs:${queue}:ready`;
  try {
    await defaultBackend.enqueue({
      jid: 'default',
      jobName: 'task',
      args: null,
      queue,
    });

    expect(await redis.zCard(key)).toBe(1);
  } finally {
    await redis.del(key);
  }
});

test('Redis worker stops cleanly when a pending claim fails', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  let rejectClaim: (error: Error) => void = () => {};
  const claimStarted = Promise.withResolvers<void>();
  const evalSpy = vi.spyOn(redis, 'evalSha').mockImplementationOnce(
    () =>
      new Promise((_resolve, reject) => {
        rejectClaim = reject;
        claimStarted.resolve();
      }) as ReturnType<typeof redis.evalSha>,
  );
  const worker = createJobWorker({
    backend,
    queues: ['stopping'],
    jobs: [],
  });
  try {
    await worker.start();
    await claimStarted.promise;
    const stopped = worker.stop();
    rejectClaim(new Error('Redis disconnected'));
    await stopped;
  } finally {
    evalSpy.mockRestore();
  }
});

describe('when Redis does not answer', () => {
  const leaseMs = 300;
  const unresponsive = new RedisJobBackend(redis, {
    keyPrefix: prefix,
    leaseMs,
    stopTimeoutMs: 50,
  });

  type Eval = typeof redis.evalSha;

  /** Runs eval number `call` in Redis or not, but never passes on the answer. */
  function loseAnswer(call: number, { runs }: { runs: boolean }) {
    const original = redis.evalSha.bind(redis) as Eval;
    const lost = Promise.withResolvers<void>();
    let calls = 0;
    const spy = vi.spyOn(redis, 'evalSha').mockImplementation(((...args) => {
      if (++calls !== call) {
        return original(...args);
      }
      const done = runs ? original(...args) : Promise.resolve();
      void done.then(() => lost.resolve());
      return new Promise(() => {});
    }) as Eval);
    return { lost: lost.promise, restore: () => spy.mockRestore() };
  }

  test('stop() gives up on a claim and survives a late error', async () => {
    const logError = vi.spyOn(getLogger('redis-jobs'), 'error');
    const claimStarted = Promise.withResolvers<void>();
    const sockets: Socket[] = [];
    // Answers the handshake, but never a claim.
    const server = createServer((socket) => {
      sockets.push(socket);
      socket.on('data', (data) => {
        const text = data.toString();
        if (text.includes('EVAL')) {
          claimStarted.resolve();
          return;
        }
        const commands = text.match(/^\*\d+\r$/gm) ?? [];
        socket.write('+OK\r\n'.repeat(commands.length));
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const { port } = server.address() as AddressInfo;
    const client = createRedis({ url: `redis://127.0.0.1:${port}` });
    try {
      await client.connect();
      const worker = new RedisJobBackend(client, {
        stopTimeoutMs: 50,
      }).createWorker({ queues: ['silent'], jobs: [] });
      await worker.start();
      await claimStarted.promise;
      await worker.stop();

      expect(logError).toHaveBeenCalledOnce();
    } finally {
      // Rejects the claim that never got an answer.
      client.destroy();
      sockets.forEach((socket) => socket.destroy());
      server.close();
    }
  });

  test('a claim without an answer is taken again when its lease ends', async () => {
    const worked = vi.fn();
    const jobs = createJobs({ queues: ['lost-claim'], backend: unresponsive });
    const task = jobs.job(async function task() {
      worked();
    });
    await task.delay();
    const options = { queues: ['lost-claim'], jobs: [task] };
    const claim = loseAnswer(1, { runs: true });
    const worker = unresponsive.createWorker(options);
    await worker.start();
    await claim.lost;
    await worker.stop();
    claim.restore();

    expect(worked).not.toHaveBeenCalled();
    expect(await redis.zCard(`${prefix}lost-claim:processing`)).toBe(1);

    const nextWorker = unresponsive.createWorker(options);
    try {
      await nextWorker.start();
      await vi.waitFor(() => expect(worked).toHaveBeenCalledOnce());
    } finally {
      await nextWorker.stop();
    }
  });

  test.each([
    { name: 'done', queue: 'lost-done', runs: false, fails: false },
    { name: 'failed', queue: 'lost-failed', runs: false, fails: true },
    { name: 'done late', queue: 'lost-late', runs: true, fails: false },
  ])(
    'a $name job without an answer is not lost',
    async ({ queue, runs, fails }) => {
      const logError = vi.spyOn(getLogger('redis-jobs'), 'error');
      const worked = vi.fn();
      const jobs = createJobs({ queues: [queue], backend: unresponsive });
      const task = jobs.job({ retry: 0 }, async function task() {
        worked();
        if (fails) {
          throw new Error('failed');
        }
      });
      await task.delay();
      const [payload] = await redis.zRange(`${prefix}${queue}:ready`, 0, -1);
      const finish = loseAnswer(2, { runs });
      const worker = unresponsive.createWorker({
        queues: [queue],
        jobs: [task],
      });
      await worker.start();
      await finish.lost;
      await worker.stop();
      finish.restore();

      expect(logError.mock.calls.map(([, message]) => message)).toEqual([
        ...(fails ? ['job failed'] : []),
        'Redis did not confirm that the job ended, it can run again',
      ]);
      // Reserved as it was, so it runs again. Not failed or counted as a retry.
      expect(await redis.zRange(`${prefix}${queue}:processing`, 0, -1)).toEqual(
        runs ? [] : [payload],
      );
      expect(await redis.zCard(`${prefix}${queue}:scheduled`)).toBe(0);
      expect(await redis.zCard(`${prefix}${queue}:failed`)).toBe(0);
      expect(worked).toHaveBeenCalledOnce();
    },
  );

  test.each([
    { name: 'TimeoutReadError', error: new TimeoutReadError(50) },
    { name: 'TimeoutError', error: new TimeoutError('timed out') },
    // Like a connection that closes. Redis may not have run the finish.
    { name: 'another error', error: new Error('Socket closed unexpectedly') },
  ])(
    'a done job whose finish fails with $name is not retried',
    async ({ error }) => {
      const queue = `timeout-${randomUUID()}`;
      const logError = vi.spyOn(getLogger('redis-jobs'), 'error');
      const worked = vi.fn();
      const jobs = createJobs({ queues: [queue], backend: unresponsive });
      const task = jobs.job({ retry: 0 }, async function task() {
        worked();
      });
      await task.delay();
      const [payload] = await redis.zRange(`${prefix}${queue}:ready`, 0, -1);
      const original = redis.evalSha.bind(redis) as Eval;
      const lost = Promise.withResolvers<void>();
      let calls = 0;
      const spy = vi.spyOn(redis, 'evalSha').mockImplementation(((...args) => {
        if (++calls !== 2) {
          return original(...args);
        }
        lost.resolve();
        return Promise.reject(error);
      }) as Eval);
      const worker = unresponsive.createWorker({
        queues: [queue],
        jobs: [task],
      });
      try {
        await worker.start();
        await lost.promise;
        await vi.waitFor(() =>
          expect(logError.mock.calls.map(([, message]) => message)).toEqual([
            'Redis did not confirm that the job ended, it can run again',
          ]),
        );
      } finally {
        await worker.stop();
        spy.mockRestore();
      }

      expect(await redis.zRange(`${prefix}${queue}:processing`, 0, -1)).toEqual(
        [payload],
      );
      expect(await redis.zCard(`${prefix}${queue}:scheduled`)).toBe(0);
      expect(await redis.zCard(`${prefix}${queue}:failed`)).toBe(0);
      expect(worked).toHaveBeenCalledOnce();
    },
  );

  test('stop() waits for a job that runs longer than the limit', async () => {
    const jobs = createJobs({ queues: ['slow'], backend: unresponsive });
    const started = Promise.withResolvers<void>();
    const finished = vi.fn();
    const slow = jobs.job(async function slow() {
      started.resolve();
      await new Promise((resolve) => setTimeout(resolve, 200));
      finished();
    });
    await slow.delay();
    const worker = unresponsive.createWorker({
      queues: ['slow'],
      jobs: [slow],
    });
    await worker.start();
    await started.promise;
    await worker.stop();

    expect(finished).toHaveBeenCalledOnce();
    expect(await redis.zCard(`${prefix}slow:processing`)).toBe(0);
  });
});

test('a done Redis job whose finish fails is not failed', async () => {
  const distribution = vi.spyOn(metrics, 'distribution');
  const logError = vi.spyOn(getLogger('redis-jobs'), 'error');
  const logInfo = vi.spyOn(getLogger('redis-jobs'), 'info');
  const jobs = createJobs({ queues: ['finish-error'], backend });
  const evalSpy = vi.spyOn(redis, 'evalSha');
  const task = jobs.job({ retry: 0 }, async function task() {
    evalSpy.mockRejectedValueOnce(new Error('transient'));
  });
  await task.delay();
  const worker = createJobWorker({
    backend,
    queues: ['finish-error'],
    jobs: [task],
  });
  try {
    await worker.start();
    await vi.waitFor(() =>
      expect(logError).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'transient' }),
        'Redis did not confirm that the job ended, it can run again',
        { jobName: 'task', jobId: expect.any(String) },
      ),
    );

    // Still reserved, so it runs again when its lease ends. Not failed: it
    // used up its retries, but it did not fail.
    expect(await redis.zCard(`${prefix}finish-error:processing`)).toBe(1);
    expect(await redis.zCard(`${prefix}finish-error:failed`)).toBe(0);
    // The run is counted once, as it ended.
    expect(
      distribution.mock.calls
        .filter(([metric]) => metric === 'job_duration_seconds')
        .map(([, , attributes]) => attributes?.outcome),
    ).toEqual(['succeeded']);
    // Redis did not confirm it, so it is not logged as done.
    expect(logInfo).not.toHaveBeenCalledWith(
      'job succeeded',
      expect.anything(),
    );
  } finally {
    await worker.stop();
  }
});

test.each([
  // String() throws for it
  { name: 'no text', thrown: Object.create(null), text: '[object Object]' },
  {
    name: 'a stack that is not text',
    thrown: Object.assign(new Error('odd stack'), { stack: 42 }),
    text: 'Error: odd stack',
  },
])(
  'a Redis job that throws a value with $name fails',
  async ({ thrown, text }) => {
    const queue = `odd-error-${randomUUID()}`;
    const jobs = createJobs({ queues: [queue], backend });
    const odd = jobs.job({ retry: 0 }, async function odd() {
      throw thrown;
    });
    await odd.delay();
    const worker = createJobWorker({ backend, queues: [queue], jobs: [odd] });
    try {
      await worker.start();
      await vi.waitFor(async () =>
        expect(await redis.zCard(`${prefix}${queue}:failed`)).toBe(1),
      );
    } finally {
      await worker.stop();
    }
    const [failed] = await backend.listFailedJobs({ queue });

    expect(failed?.lastError).toBe(text);
  },
);

test('a bug in the Redis worker is logged, and does not stop the process', async () => {
  const queue = `worker-bug-${randomUUID()}`;
  const logger = getLogger('redis-jobs');
  jobsOutOfModel(backend, 'a bug in the worker');
  const logError = vi.spyOn(logger, 'error');
  // A bug where the worker handles a failed run
  logError.mockImplementationOnce(() => {
    throw new Error('bug');
  });
  const jobs = createJobs({ queues: [queue], backend });
  const fails = jobs.job({ retry: 0 }, async function fails() {
    throw new Error('job error');
  });
  await fails.delay();
  const worker = createJobWorker({ backend, queues: [queue], jobs: [fails] });
  try {
    await worker.start();
    await vi.waitFor(() =>
      expect(logError).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'bug' }),
        'redis job worker error',
        { jobName: 'fails', jobId: expect.any(String) },
      ),
    );
  } finally {
    await worker.stop();
  }

  expect(logError.mock.calls[0]?.[1]).toBe('job failed');
});

test('Redis worker finishes and retries cleanly when handler mutates args', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const jobs = createJobs({ queues: ['mutate'], backend });
  const receivedArgs: Array<{ count: number }> = [];
  let attempts = 0;

  const mutating = jobs.job(
    { retry: 1 },
    async function mutating(args: { count: number }) {
      receivedArgs.push({ ...args });
      // Mutate args in-place before failing on attempt 1 and succeeding on attempt 2
      args.count += 100;
      attempts++;
      if (attempts === 1) {
        throw new Error('fail after mutation');
      }
    },
  );

  await mutating.delay({ count: 1 });
  const worker = createJobWorker({
    backend,
    queues: ['mutate'],
    jobs: [mutating],
  });
  try {
    await worker.start();
    await vi.waitFor(() => expect(attempts).toBe(2), { timeout: 3000 });

    expect(await redis.zCard(`${prefix}mutate:processing`)).toBe(0);
    // Retry must receive clean original args, not the mutated payload from attempt 1
    expect(receivedArgs).toEqual([{ count: 1 }, { count: 1 }]);
  } finally {
    await worker.stop();
  }
});

test('Redis jobs record metrics for adds, runs and lag', async () => {
  const increment = vi.spyOn(metrics, 'increment');
  const distribution = vi.spyOn(metrics, 'distribution');
  const queue = `metrics-${randomUUID()}`;
  const jobs = createJobs({ queues: [queue], backend });
  let runs = 0;
  const flaky = jobs.job(
    { retry: 1, at: new Date(Date.now() - 60_000) },
    async function flaky() {
      runs++;
      if (runs === 1) {
        throw new Error('try again');
      }
    },
  );
  const broken = jobs.job({ retry: 0 }, async function broken() {
    throw new Error('broken');
  });
  const old = jobs.job(async function old() {});
  await flaky.delay();
  await broken.delay();

  expect(increment.mock.calls).toEqual([
    ['jobs_enqueued_total', 1, { job: 'flaky', queue }],
    ['jobs_enqueued_total', 1, { job: 'broken', queue }],
  ]);

  // Added by a version without runAt, so its lag is not known.
  jobsOutOfModel(backend, 'a job added by hand');
  await redis.zAdd(`${prefix}${queue}:ready`, {
    score: 0,
    value: JSON.stringify({ jid: 'old', jobName: 'old', queue, attempt: 0 }),
  });

  const worker = createJobWorker({
    backend,
    queues: [queue],
    jobs: [flaky, broken, old],
  });
  const runsOf = (name: string) =>
    distribution.mock.calls
      .filter(([metric, , attributes]) => {
        return metric === 'job_duration_seconds' && attributes?.job === name;
      })
      .map(([, , attributes]) => attributes?.outcome);
  try {
    await worker.start();
    await vi.waitFor(() => expect(runsOf('flaky')).toHaveLength(2), {
      timeout: 3000,
    });
  } finally {
    await worker.stop();
  }

  expect(runsOf('flaky')).toEqual(['retried', 'succeeded']);
  expect(runsOf('broken')).toEqual(['failed']);
  expect(runsOf('old')).toEqual(['succeeded']);

  for (const [metric, value, attributes] of distribution.mock.calls) {
    expect(value).toBeGreaterThanOrEqual(0);
    expect(attributes?.queue).toBe(queue);
    expect(metric).toMatch(/^job_(duration|lag)_seconds$/);
  }

  const lags = distribution.mock.calls
    .filter(([metric]) => metric === 'job_lag_seconds')
    .map(([, value, attributes]) => [attributes?.job, value]);

  // Due a minute ago, then again a second after the failure.
  expect(lags).toEqual(
    expect.arrayContaining([
      ['flaky', expect.closeTo(60, -1)],
      ['broken', expect.closeTo(0, -1)],
      ['flaky', expect.closeTo(0, -1)],
    ]),
  );
  expect(lags).toHaveLength(3);
});

test('a metrics adapter that throws does not change how a job ends', async () => {
  const emitWarning = vi
    .spyOn(process, 'emitWarning')
    .mockImplementation(() => {});
  const calls: string[] = [];
  const fail = (name: string) => {
    calls.push(name);
    throw new Error('metrics are down');
  };
  const unsubscribe = metrics.subscribe({
    increment: fail,
    gauge: fail,
    distribution: fail,
    timing: fail,
  });
  const queue = `metrics-down-${randomUUID()}`;
  const jobs = createJobs({ queues: [queue], backend });
  const runs = vi.fn();
  const task = jobs.job(async function task() {
    runs();
  });
  const worker = createJobWorker({
    backend,
    queues: [queue],
    jobs: [task],
  });
  try {
    await expect(task.delay()).resolves.toBeTruthy();

    await worker.start();
    await vi.waitFor(() =>
      expect(calls).toEqual([
        'jobs_enqueued_total',
        'job_lag_seconds',
        'job_duration_seconds',
      ]),
    );

    // Only the first error of the adapter is reported.
    expect(emitWarning).toHaveBeenCalledOnce();
  } finally {
    await worker.stop();
    unsubscribe();
    emitWarning.mockRestore();
  }

  expect(runs).toHaveBeenCalledOnce();
  expect(await redis.zCard(`${prefix}${queue}:scheduled`)).toBe(0);
  expect(await redis.zCard(`${prefix}${queue}:processing`)).toBe(0);
});

test('Redis backend claims scheduled jobs with null priority without losing them', async () => {
  const queue = 'null-priority';
  const payload = JSON.stringify({
    jid: 'null-prio-1',
    jobName: 'runNullPriority',
    args: { ok: true },
    queue,
    priority: null,
    attempt: 0,
  });
  jobsOutOfModel(backend, 'a job added by hand');
  await redis.zAdd(`${prefix}${queue}:scheduled`, {
    score: Date.now() - 10,
    value: payload,
  });

  const ran = vi.fn();
  const jobs = createJobs({ queues: [queue], backend });
  const task = jobs.job(async function runNullPriority(args: { ok: boolean }) {
    ran(args);
  });
  const worker = createJobWorker({
    backend,
    queues: [queue],
    jobs: [task],
  });
  try {
    await worker.start();
    await vi.waitFor(() => expect(ran).toHaveBeenCalledWith({ ok: true }));
  } finally {
    await worker.stop();
  }
});

test('Redis backend validates leaseMs, stopTimeoutMs, concurrency and idleMs', () => {
  for (const leaseMs of [0, -1, NaN, Infinity]) {
    expect(() => new RedisJobBackend(redis, { leaseMs })).toThrow(RangeError);
  }
  for (const stopTimeoutMs of [-1, NaN, Infinity]) {
    expect(() => new RedisJobBackend(redis, { stopTimeoutMs })).toThrow(
      RangeError,
    );
  }
  for (const concurrency of [0, -1, 1.5, NaN, Infinity]) {
    expect(() => new RedisJobBackend(redis, { concurrency })).toThrow(
      RangeError,
    );
  }
  for (const idleMs of [0, -1, NaN, Infinity]) {
    expect(() => new RedisJobBackend(redis, { idleMs })).toThrow(RangeError);
  }
});

test('Redis worker runs up to `concurrency` jobs at the same time', async () => {
  const concurrent = new RedisJobBackend(redis, {
    keyPrefix: prefix,
    concurrency: 2,
  });
  const jobs = createJobs({ queues: ['concurrent'], backend: concurrent });
  const release = Promise.withResolvers<void>();
  const started: number[] = [];
  const finished: number[] = [];
  let active = 0;
  let mostActive = 0;
  const task = jobs.job(async function concurrentTask(n: number) {
    started.push(n);
    mostActive = Math.max(mostActive, ++active);
    await release.promise;
    active--;
    finished.push(n);
  });

  for (const n of [1, 2, 3]) {
    await task.delay(n);
  }
  const worker = createJobWorker({
    backend: concurrent,
    queues: ['concurrent'],
    jobs: [task],
  });
  try {
    await worker.start();
    await vi.waitFor(() => expect(started).toHaveLength(2));
    // A third job waits for a free slot.
    await new Promise((resolve) => setTimeout(resolve, 200));

    expect(started).toHaveLength(2);

    release.resolve();
    await vi.waitFor(() => expect(finished).toHaveLength(3));

    expect(mostActive).toBe(2);
  } finally {
    await worker.stop();
  }
});

test('Redis worker stop() waits for all running jobs', async () => {
  const concurrent = new RedisJobBackend(redis, {
    keyPrefix: prefix,
    concurrency: 3,
  });
  const jobs = createJobs({ queues: ['concurrent-stop'], backend: concurrent });
  const release = Promise.withResolvers<void>();
  const started = vi.fn();
  const finished = vi.fn();
  const task = jobs.job(async function concurrentStop() {
    started();
    await release.promise;
    finished();
  });

  for (let i = 0; i < 3; i++) {
    await task.delay();
  }
  const worker = createJobWorker({
    backend: concurrent,
    queues: ['concurrent-stop'],
    jobs: [task],
  });
  await worker.start();
  await vi.waitFor(() => expect(started).toHaveBeenCalledTimes(3));
  let stopped = false;
  const stopping = worker.stop().then(() => {
    stopped = true;
  });
  await new Promise((resolve) => setImmediate(resolve));

  expect(stopped).toBe(false);
  expect(finished).not.toHaveBeenCalled();

  release.resolve();
  await stopping;

  expect(finished).toHaveBeenCalledTimes(3);
  expect(await redis.zCard(`${prefix}concurrent-stop:processing`)).toBe(0);
});

test('Redis worker logs a job it could not finish and goes on', async () => {
  const logError = vi.spyOn(getLogger('redis-jobs'), 'error');
  const jobs = createJobs({ queues: ['finish-fails'], backend });
  const evalSpy = vi.spyOn(redis, 'evalSha');
  const calls: string[] = [];
  const task = jobs.job({ retry: 0 }, async function finishFails(name: string) {
    calls.push(name);
    evalSpy.mockRejectedValueOnce(new Error(name));
    if (name === 'second') {
      throw new Error('failed');
    }
  });
  await task.delay('first');
  const worker = createJobWorker({
    backend,
    queues: ['finish-fails'],
    jobs: [task],
  });
  try {
    await worker.start();
    await vi.waitFor(() =>
      expect(logError).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'first' }),
        'Redis did not confirm that the job ended, it can run again',
        { jobName: 'finishFails', jobId: expect.any(String) },
      ),
    );
    // A failed job that can not be finished is logged too.
    await task.delay('second');
    await vi.waitFor(() =>
      expect(logError).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'second' }),
        'Redis did not confirm that the job ended, it can run again',
        { jobName: 'finishFails', jobId: expect.any(String) },
      ),
    );

    expect(calls).toEqual(['first', 'second']);
    // Both are still reserved, so they run again when their leases end.
    expect(await redis.zCard(`${prefix}finish-fails:processing`)).toBe(2);
    expect(await redis.zCard(`${prefix}finish-fails:failed`)).toBe(0);
  } finally {
    await worker.stop();
    evalSpy.mockRestore();
  }
});

test('Redis worker start() waits for an in-progress stop() before restarting', async () => {
  const jobs = createJobs({ queues: ['restart'], backend });
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let calls = 0;

  const task = jobs.job(async function restartTask() {
    calls++;
    if (calls === 1) {
      started.resolve();
      await release.promise;
    }
  });

  await task.delay();
  const worker = createJobWorker({
    backend,
    queues: ['restart'],
    jobs: [task],
  });
  await worker.start();
  await started.promise;

  const stopping = worker.stop();
  const restarting = worker.start();
  release.resolve();
  await stopping;
  await restarting;

  await task.delay();
  await vi.waitFor(() => expect(calls).toBe(2));
  await worker.stop();
});

describe('an idle Redis worker', () => {
  const idle = new RedisJobBackend(redis, {
    keyPrefix: prefix,
    idleMs: 60_000,
  });
  const sleep = (ms: number) =>
    new Promise((resolve) => setTimeout(resolve, ms));

  async function startIdleWorker(queue: string) {
    const worked = vi.fn();
    const jobs = createJobs({ queues: [queue], backend: idle });
    const task = jobs.job(async function task() {
      worked();
    });
    const worker = idle.createWorker({ queues: [queue], jobs: [task] });
    const evalSpy = vi.spyOn(redis, 'evalSha');
    // Remembers the id of the wakeup connection, before it subscribes.
    const duplicate = redis.duplicate.bind(redis);
    let wakeupId: number | undefined;
    let wakeups: ReturnType<typeof redis.duplicate> | undefined;
    const duplicateSpy = vi
      .spyOn(redis, 'duplicate')
      .mockImplementationOnce(() => {
        const connection = duplicate();
        wakeups = connection;
        const connect = connection.connect.bind(connection);
        vi.spyOn(connection, 'connect').mockImplementationOnce(async () => {
          await connect();
          wakeupId = await connection.clientId();
          return connection;
        });
        return connection;
      });
    await worker.start();
    duplicateSpy.mockRestore();
    const channel = `${prefix}${queue}:wakeup`;
    await vi.waitFor(async () =>
      expect((await redis.pubSubNumSub(channel))[channel]).toBe(1),
    );
    const killWakeups = () => redis.clientKill({ filter: 'ID', id: wakeupId! });
    // An error, as before a reconnect, but the connection stays as it is.
    const wakeupsFail = () => wakeups!.emit('error', new Error('lost'));
    return { task, worked, worker, evalSpy, killWakeups, wakeupsFail };
  }

  test('does not poll, and wakes up when a job is added', async () => {
    const { task, worked, worker, evalSpy } = await startIdleWorker(
      `wakeup-${randomUUID()}`,
    );
    try {
      await sleep(50);
      const claims = evalSpy.mock.calls.length;
      await sleep(500);

      // Polling would claim about every 100 ms.
      expect(evalSpy.mock.calls.length).toBe(claims);

      await task.delay();
      await vi.waitFor(() => expect(worked).toHaveBeenCalledOnce(), {
        timeout: 1000,
      });
    } finally {
      await worker.stop();
      evalSpy.mockRestore();
    }
  });

  test('waits for a scheduled job, and for a lease that ends', async () => {
    const queue = `wakeup-${randomUUID()}`;
    const { worked, worker, evalSpy } = await startIdleWorker(queue);
    try {
      const jobs = createJobs({ queues: [queue], backend: idle });
      const later = jobs.job(
        { at: new Date(Date.now() + 300) },
        async function task() {},
      );
      await later.delay();
      await sleep(150);

      expect(worked).not.toHaveBeenCalled();

      await vi.waitFor(() => expect(worked).toHaveBeenCalledOnce(), {
        timeout: 1000,
      });

      // A job claimed by a worker that died: wait for its lease to end.
      const payload = JSON.stringify({
        jid: 'abandoned',
        jobName: 'task',
        args: [],
        queue,
        attempt: 0,
      });
      jobsOutOfModel(idle, 'a job added by hand');
      await redis.zAdd(`${prefix}${queue}:processing`, {
        score: Date.now() + 300,
        value: payload,
      });
      // Wake the worker up, so it sees the lease.
      await redis.publish(`${prefix}${queue}:wakeup`, '');
      await vi.waitFor(() => expect(worked).toHaveBeenCalledTimes(2), {
        timeout: 1000,
      });
    } finally {
      await worker.stop();
      evalSpy.mockRestore();
    }
  });

  test('looks for jobs it did not hear about while it reconnected', async () => {
    const queue = `wakeup-${randomUUID()}`;
    const { task, worked, worker, evalSpy, killWakeups } =
      await startIdleWorker(queue);
    const channel = `${prefix}${queue}:wakeup`;
    try {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const logError = vi.spyOn(getLogger('redis-jobs'), 'error');
      // Added without a wakeup, so the worker does not hear about it.
      jobsOutOfModel(idle, 'a job added by hand');
      await redis.zAdd(`${prefix}${queue}:ready`, {
        score: 0,
        value: JSON.stringify({
          jid: 'silent',
          jobName: 'task',
          args: [],
          queue,
          attempt: 0,
        }),
      });
      await sleep(200);

      expect(worked).not.toHaveBeenCalled();

      await killWakeups();
      await vi.waitFor(() => expect(worked).toHaveBeenCalledOnce(), {
        timeout: 2000,
      });

      expect(logError).toHaveBeenCalledWith(
        expect.any(Error),
        'redis job wakeup connection error',
      );

      // Subscribed again after the reconnect, and it does not poll any more.
      await vi.waitFor(async () =>
        expect((await redis.pubSubNumSub(channel))[channel]).toBe(1),
      );
      await sleep(200);
      const claims = evalSpy.mock.calls.length;
      await sleep(500);

      expect(evalSpy.mock.calls.length).toBe(claims);

      await task.delay();
      await vi.waitFor(() => expect(worked).toHaveBeenCalledTimes(2), {
        timeout: 1000,
      });
    } finally {
      await worker.stop();
      evalSpy.mockRestore();
    }
  });

  test('polls at once when its wakeup connection fails', async () => {
    const queue = `wakeup-${randomUUID()}`;
    const { worked, worker, evalSpy, wakeupsFail } =
      await startIdleWorker(queue);
    try {
      const logError = vi.spyOn(getLogger('redis-jobs'), 'error');
      // Waits for a wakeup, up to idleMs.
      await sleep(50);
      wakeupsFail();
      wakeupsFail();

      expect(logError).toHaveBeenCalledTimes(2);

      // Added without a wakeup, as one would be lost while it reconnects.
      jobsOutOfModel(idle, 'a job added by hand');
      await redis.zAdd(`${prefix}${queue}:ready`, {
        score: 0,
        value: JSON.stringify({
          jid: 'unheard',
          jobName: 'task',
          args: [],
          queue,
          attempt: 0,
        }),
      });
      await vi.waitFor(() => expect(worked).toHaveBeenCalledOnce(), {
        timeout: 1000,
      });
    } finally {
      await worker.stop();
      evalSpy.mockRestore();
    }
  });

  test('waits for the retry of a job that failed while it was idle', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const queue = `wakeup-${randomUUID()}`;
    const concurrent = new RedisJobBackend(redis, {
      keyPrefix: prefix,
      idleMs: 60_000,
      concurrency: 2,
    });
    const jobs = createJobs({ queues: [queue], backend: concurrent });
    let calls = 0;
    const flaky = jobs.job({ retry: 1 }, async function flaky() {
      calls++;
      if (calls === 1) {
        await sleep(100);
        throw new Error('try again');
      }
    });
    await flaky.delay();
    const worker = concurrent.createWorker({ queues: [queue], jobs: [flaky] });
    try {
      await worker.start();
      // The retry is due after 1 second, long before the lease ends.
      await vi.waitFor(() => expect(calls).toBe(2), { timeout: 2500 });
    } finally {
      await worker.stop();
    }
  });

  test('polls when it cannot subscribe, and tries again later', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const logError = vi.spyOn(getLogger('redis-jobs'), 'error');
    const retrying = new RedisJobBackend(redis, {
      keyPrefix: prefix,
      idleMs: 300,
    });
    const duplicate = redis.duplicate.bind(redis);
    const connections: ReturnType<typeof redis.duplicate>[] = [];
    const duplicateSpy = vi.spyOn(redis, 'duplicate').mockImplementation(() => {
      const connection = duplicate();
      if (!connections.length) {
        // For example an ACL without pub/sub.
        vi.spyOn(connection, 'subscribe').mockRejectedValue(
          new Error('NOPERM'),
        );
      }
      connections.push(connection);
      return connection;
    });
    const queue = `wakeup-${randomUUID()}`;
    const channel = `${prefix}${queue}:wakeup`;
    const worked = vi.fn();
    const jobs = createJobs({ queues: [queue], backend: retrying });
    const task = jobs.job(async function task() {
      worked();
    });
    const worker = retrying.createWorker({ queues: [queue], jobs: [task] });
    try {
      await worker.start();
      await vi.waitFor(() =>
        expect(logError).toHaveBeenCalledWith(
          expect.any(Error),
          'redis job worker polls, listens again later',
        ),
      );

      // The connection that could not subscribe is closed.
      expect(connections[0].isOpen).toBe(false);

      jobsOutOfModel(retrying, 'a job added by hand');
      await redis.zAdd(`${prefix}${queue}:ready`, {
        score: 0,
        value: JSON.stringify({
          jid: 'polled',
          jobName: 'task',
          args: [],
          queue,
          attempt: 0,
        }),
      });
      await vi.waitFor(() => expect(worked).toHaveBeenCalledOnce(), {
        timeout: 1000,
      });

      // Listens again after `idleMs`.
      await vi.waitFor(async () =>
        expect((await redis.pubSubNumSub(channel))[channel]).toBe(1),
      );

      expect(connections).toHaveLength(2);

      await task.delay();
      await vi.waitFor(() => expect(worked).toHaveBeenCalledTimes(2));
    } finally {
      await worker.stop();
      duplicateSpy.mockRestore();
    }
    // Errors after stop() are not logged.
    logError.mockClear();
    connections[0].emit('error', new Error('late'));

    expect(logError).not.toHaveBeenCalled();
  });

  test('waits longer each time it cannot subscribe', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const retrying = new RedisJobBackend(redis, {
      keyPrefix: prefix,
      idleMs: 100,
    });
    const duplicate = redis.duplicate.bind(redis);
    const duplicateSpy = vi.spyOn(redis, 'duplicate').mockImplementation(() => {
      const connection = duplicate();
      vi.spyOn(connection, 'subscribe').mockRejectedValue(new Error('NOPERM'));
      return connection;
    });
    const worker = retrying.createWorker({
      queues: [`wakeup-${randomUUID()}`],
      jobs: [],
    });
    try {
      await worker.start();
      // Tries at about 0, 100 and 300 ms, then at 700 ms. Without the
      // doubling it would have tried 5 times.
      await sleep(550);

      expect(duplicateSpy).toHaveBeenCalledTimes(3);
    } finally {
      await worker.stop();
      duplicateSpy.mockRestore();
    }
  });

  test('stop() cancels listening again later', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const logError = vi.spyOn(getLogger('redis-jobs'), 'error');
    const retrying = new RedisJobBackend(redis, {
      keyPrefix: prefix,
      idleMs: 100,
    });
    const duplicate = redis.duplicate.bind(redis);
    const duplicateSpy = vi.spyOn(redis, 'duplicate').mockImplementation(() => {
      const connection = duplicate();
      vi.spyOn(connection, 'subscribe').mockRejectedValue(new Error('NOPERM'));
      return connection;
    });
    const worker = retrying.createWorker({
      queues: [`wakeup-${randomUUID()}`],
      jobs: [],
    });
    try {
      await worker.start();
      await vi.waitFor(() =>
        expect(logError).toHaveBeenCalledWith(
          expect.any(Error),
          'redis job worker polls, listens again later',
        ),
      );
      await worker.stop();
      await sleep(200);

      expect(duplicateSpy).toHaveBeenCalledOnce();
    } finally {
      duplicateSpy.mockRestore();
    }
  });

  test('enqueue() stores the job when the wakeup fails', async () => {
    const logError = vi.spyOn(getLogger('redis-jobs'), 'error');
    const queue = `wakeup-${randomUUID()}`;
    const publishSpy = vi
      .spyOn(redis, 'publish')
      .mockRejectedValueOnce(new Error('no wakeup'));
    try {
      await backend.enqueue({
        jid: 'unheard',
        jobName: 'task',
        args: null,
        queue,
      });
    } finally {
      publishSpy.mockRestore();
    }

    expect(await redis.zCard(`${prefix}${queue}:ready`)).toBe(1);
    expect(logError).toHaveBeenCalledWith(
      expect.any(Error),
      'could not wake up redis job workers',
      { jobName: 'task', jobId: 'unheard' },
    );
  });

  test('ignores a connection that fails after stop()', async () => {
    const logError = vi.spyOn(getLogger('redis-jobs'), 'error');
    const duplicate = redis.duplicate.bind(redis);
    const connectStarted = Promise.withResolvers<void>();
    const failConnect = Promise.withResolvers<void>();
    const duplicateSpy = vi.spyOn(redis, 'duplicate').mockImplementation(() => {
      const connection = duplicate();
      vi.spyOn(connection, 'connect').mockImplementation(async () => {
        connectStarted.resolve();
        await failConnect.promise;
        throw new Error('too late');
      });
      return connection;
    });
    const worker = idle.createWorker({
      queues: [`wakeup-${randomUUID()}`],
      jobs: [],
    });
    try {
      await worker.start();
      await connectStarted.promise;
      await worker.stop();
      failConnect.resolve();
      await sleep(10);

      expect(logError).not.toHaveBeenCalled();
    } finally {
      duplicateSpy.mockRestore();
    }
  });
});

test('a Redis job with a key that waits keeps its schedule', async () => {
  const jobs = createJobs({ queues: ['keyed-schedule'], backend });
  const remind = jobs.job(async function remind() {});
  const at = new Date('2030-01-01T12:00:00Z');

  await remind.delay(undefined, { key: 'booking-1', at });
  await remind.delay(undefined, {
    key: 'booking-1',
    at: new Date('2031-01-01T12:00:00Z'),
  });
  const scheduled = await redis.zRangeWithScores(
    `${prefix}keyed-schedule:scheduled`,
    0,
    -1,
  );

  expect(scheduled.map(({ score }) => score)).toEqual([at.getTime()]);
});

test('a Redis job with a key wakes the workers after it is added', async () => {
  const queue = `keyed-wakeup-${randomUUID()}`;
  const sent: string[] = [];
  const evalScript = redis.eval.bind(redis) as typeof redis.eval;
  const publish = redis.publish.bind(redis) as typeof redis.publish;
  // Redis does not have the script, as after a restart: EVAL comes after it.
  const evalShaSpy = vi
    .spyOn(redis, 'evalSha')
    .mockRejectedValueOnce(new Error('NOSCRIPT No matching script'));
  const evalSpy = vi.spyOn(redis, 'eval').mockImplementation(((...args) => {
    sent.push('add');
    return evalScript(...args);
  }) as typeof redis.eval);
  const publishSpy = vi.spyOn(redis, 'publish').mockImplementation(((
    ...args
  ) => {
    sent.push('wakeup');
    return publish(...args);
  }) as typeof redis.publish);
  const job = { jid: 'task:once', key: 'once', jobName: 'task', args: null };
  try {
    expect(await backend.enqueue({ ...job, queue })).toBe(true);
    expect(sent).toEqual(['add', 'wakeup']);
    // Not added, so no wakeup.
    expect(await backend.enqueue({ ...job, queue })).toBe(false);
    expect(sent).toEqual(['add', 'wakeup']);
  } finally {
    evalShaSpy.mockRestore();
    evalSpy.mockRestore();
    publishSpy.mockRestore();
  }

  expect(await redis.zCard(`${prefix}${queue}:ready`)).toBe(1);
});

test('a Redis job with a key is added once while it waits or runs', async () => {
  const increment = vi.spyOn(metrics, 'increment');
  const jobs = createJobs({ queues: ['keyed'], backend });
  const received: unknown[] = [];
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  const task = jobs.job(async function task(args: { n: number }) {
    received.push(args);
    if (args.n === 1) {
      await released;
    }
  });
  const other = jobs.job(async function other() {});
  const jobKey = `${prefix}key:task:k`;

  expect(
    await Promise.all([
      task.delay({ n: 1 }, { key: 'k' }),
      task.delay({ n: 1 }, { key: 'k' }),
    ]),
  ).toEqual(['task:k', 'task:k']);
  // The key is for one job name.
  expect(await other.delay(undefined, { key: 'k' })).toBe('other:k');
  // Only the jobs that were added are counted.
  expect(
    increment.mock.calls.filter(([name]) => name === 'jobs_enqueued_total'),
  ).toHaveLength(2);
  expect(await redis.zCard(`${prefix}keyed:ready`)).toBe(2);

  const worker = createJobWorker({
    backend,
    queues: ['keyed'],
    jobs: [task, other],
  });
  try {
    await worker.start();
    await vi.waitFor(() => expect(received).toEqual([{ n: 1 }]));

    expect(await task.delay({ n: 2 }, { key: 'k' })).toBe('task:k');

    release();
    await vi.waitFor(async () => expect(await redis.exists(jobKey)).toBe(0));

    // Done jobs do not hold their key.
    await task.delay({ n: 3 }, { key: 'k' });
    await vi.waitFor(() => expect(received).toEqual([{ n: 1 }, { n: 3 }]));
    await vi.waitFor(async () => expect(await redis.exists(jobKey)).toBe(0));

    expect(await redis.exists(`${prefix}key:other:k`)).toBe(0);
  } finally {
    await worker.stop();
  }
});

test('a Redis job with a key holds it while it waits to retry, not when it failed', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const jobs = createJobs({ queues: ['keyed-retry'], backend });
  let runs = 0;
  const task = jobs.job({ retry: 1 }, async function task() {
    runs++;
    if (runs <= 2) {
      throw new Error(`failure ${runs}`);
    }
  });
  await task.delay(undefined, { key: 'k' });
  const worker = createJobWorker({
    backend,
    queues: ['keyed-retry'],
    jobs: [task],
  });
  try {
    await worker.start();
    await vi.waitFor(async () =>
      expect(await redis.zCard(`${prefix}keyed-retry:scheduled`)).toBe(1),
    );
    await task.delay(undefined, { key: 'k' });

    expect(await redis.zCard(`${prefix}keyed-retry:ready`)).toBe(0);
    expect(await redis.zCard(`${prefix}keyed-retry:scheduled`)).toBe(1);

    await vi.waitFor(
      async () =>
        expect(await redis.zCard(`${prefix}keyed-retry:failed`)).toBe(1),
      { timeout: 3000 },
    );

    expect(await redis.exists(`${prefix}key:task:k`)).toBe(0);

    await task.delay(undefined, { key: 'k' });
    await vi.waitFor(() => expect(runs).toBe(3));
    await vi.waitFor(async () =>
      expect(await redis.exists(`${prefix}key:task:k`)).toBe(0),
    );
  } finally {
    await worker.stop();
  }
});

describe('failed Redis jobs', () => {
  // Glob characters in the prefix are matched as they are.
  const failedPrefix = `${prefix}[f]*:`;
  const failedBackend = new RedisJobBackend(redis, {
    keyPrefix: failedPrefix,
    idleMs: 60_000,
  });
  const failedKey = (queue: string) => `${failedPrefix}${queue}:failed`;

  test('can be listed, retried once and run again', async () => {
    // Found by the pattern without escaping.
    jobsOutOfModel(failedBackend, 'failed jobs added by hand');
    await redis.zAdd(`${prefix}f-other:mail:failed`, {
      score: 1,
      value: JSON.stringify({ jid: 'other', jobName: 'x', attempt: 1 }),
    });
    // Failed before express-extras saved the error.
    await redis.zAdd(failedKey('old'), {
      score: 1000,
      value: JSON.stringify({
        jid: 'old',
        jobName: 'old',
        queue: 'old',
        args: null,
        attempt: 26,
      }),
    });
    const jobs = createJobs({
      queues: ['mail', 'reports'],
      backend: failedBackend,
    });
    let broken = true;
    const ran: unknown[] = [];
    const send = jobs.job({ retry: 0 }, async function send(args: unknown) {
      ran.push(args);
      if (broken) {
        throw new Error('broken');
      }
    });
    const report = jobs.job(
      { retry: 0, queue: 'reports', priority: 5 },
      async function report() {
        ran.push('report');
        if (broken) {
          // oxlint-disable-next-line no-throw-literal
          throw 'report broken';
        }
      },
    );
    const worker = createJobWorker({
      backend: failedBackend,
      queues: ['mail', 'reports'],
      jobs: [send, report],
    });
    try {
      await worker.start();
      const first = await send.delay({ to: 'a' });
      await vi.waitFor(async () =>
        expect(await redis.zCard(failedKey('mail'))).toBe(1),
      );
      const second = await send.delay();
      await vi.waitFor(async () =>
        expect(await redis.zCard(failedKey('mail'))).toBe(2),
      );
      const third = await report.delay();
      await vi.waitFor(async () =>
        expect(await redis.zCard(failedKey('reports'))).toBe(1),
      );

      const failed = await failedBackend.listFailedJobs();

      expect(failed).toEqual([
        {
          id: third,
          jobName: 'report',
          queue: 'reports',
          args: undefined,
          attempts: 1,
          failedAt: expect.any(Date),
          lastError: 'report broken',
        },
        {
          id: second,
          jobName: 'send',
          queue: 'mail',
          args: undefined,
          attempts: 1,
          failedAt: expect.any(Date),
          lastError: expect.stringMatching(/^Error: broken\n/),
        },
        {
          id: first,
          jobName: 'send',
          queue: 'mail',
          args: { to: 'a' },
          attempts: 1,
          failedAt: expect.any(Date),
          lastError: expect.stringMatching(/^Error: broken\n/),
        },
        {
          id: 'old',
          jobName: 'old',
          queue: 'old',
          args: null,
          attempts: 26,
          failedAt: new Date(1000),
          lastError: null,
        },
      ]);
      expect(await failedBackend.listFailedJobs({ limit: 2 })).toEqual(
        failed.slice(0, 2),
      );
      expect(
        await failedBackend.listFailedJobs({ queue: 'mail', limit: 1 }),
      ).toEqual([failed[1]]);
      expect(await failedBackend.listFailedJobs({ queue: 'none' })).toEqual([]);
      await expect(failedBackend.listFailedJobs({ limit: 0 })).rejects.toThrow(
        'limit must be a positive integer',
      );

      broken = false;

      expect(await failedBackend.retryFailedJob('missing')).toBe(false);

      // Retried at the same time, it runs once.
      const retried = await Promise.all([
        failedBackend.retryFailedJob(first),
        failedBackend.retryFailedJob(first),
      ]);

      expect(retried.filter(Boolean)).toEqual([true]);

      await vi.waitFor(() =>
        expect(ran).toEqual([{ to: 'a' }, undefined, 'report', { to: 'a' }]),
      );

      expect(await failedBackend.retryFailedJob(first)).toBe(false);

      expect(
        await failedBackend.retryFailedJobs({ queue: 'mail', jobName: 'x' }),
      ).toBe(0);
      expect(await failedBackend.retryFailedJobs({ jobName: 'report' })).toBe(
        1,
      );

      await vi.waitFor(() => expect(ran).toHaveLength(5));

      expect(await failedBackend.retryFailedJobs({ queue: 'mail' })).toBe(1);

      await vi.waitFor(() => expect(ran).toHaveLength(6));

      expect(ran.slice(4)).toEqual(['report', undefined]);
    } finally {
      await worker.stop();
    }

    expect(
      await failedBackend.deleteFailedJobs({ before: new Date(1000) }),
    ).toBe(0);
    expect(
      await failedBackend.deleteFailedJobs({ before: new Date(1001) }),
    ).toBe(1);
    expect(await failedBackend.listFailedJobs()).toEqual([]);
    expect(await redis.zCard(`${prefix}f-other:mail:failed`)).toBe(1);
  });

  test('a retried job gets all its retries again, with its priority', async () => {
    const payload = {
      jid: 'again',
      jobName: 'again',
      queue: 'again',
      args: [1],
      priority: 3,
      attempt: 4,
      lastError: 'old',
      runAt: Date.now() - 60_000,
    };
    jobsOutOfModel(failedBackend, 'failed jobs added by hand');
    await redis.zAdd(failedKey('again'), {
      score: Date.now(),
      value: JSON.stringify(payload),
    });
    await redis.zAdd(failedKey('again'), {
      score: Date.now(),
      value: JSON.stringify({ ...payload, jid: 'no-priority', priority: null }),
    });

    const before = Date.now();

    expect(await failedBackend.retryFailedJobs()).toBe(2);

    const ready = await redis.zRangeWithScores(
      `${failedPrefix}again:ready`,
      0,
      -1,
    );
    // Due now, so the lag does not count the time it was failed.
    const runAt = expect.toSatisfy((ms: number) => ms >= before);

    expect(
      ready.map(({ value, score }) => ({ job: JSON.parse(value), score })),
    ).toEqual([
      {
        job: {
          ...payload,
          jid: 'no-priority',
          priority: null,
          attempt: 0,
          runAt,
        },
        score: 0,
      },
      { job: { ...payload, attempt: 0, runAt }, score: 3 },
    ]);

    await redis.del(`${failedPrefix}again:ready`);

    expect(await failedBackend.deleteFailedJobs()).toBe(0);
  });

  test('a retry is kept when the wakeup fails', async () => {
    const logError = vi.spyOn(getLogger('redis-jobs'), 'error');
    jobsOutOfModel(failedBackend, 'a failed job added by hand');
    await redis.zAdd(failedKey('unheard'), {
      score: Date.now(),
      value: JSON.stringify({
        jid: 'unheard',
        jobName: 'task',
        queue: 'unheard',
        attempt: 1,
      }),
    });
    const publishSpy = vi
      .spyOn(redis, 'publish')
      .mockRejectedValueOnce(new Error('no wakeup'));
    try {
      expect(await failedBackend.retryFailedJob('unheard')).toBe(true);
    } finally {
      publishSpy.mockRestore();
    }

    expect(await redis.zCard(`${failedPrefix}unheard:ready`)).toBe(1);
    expect(logError).toHaveBeenCalledWith(
      expect.any(Error),
      'could not wake up redis job workers',
      { queue: 'unheard' },
    );
  });
});

test('a retried Redis job with a key takes the key again, unless another job holds it', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const jobs = createJobs({ queues: ['keyed-failed'], backend });
  let broken = true;
  const ran: unknown[] = [];
  const task = jobs.job({ retry: 0 }, async function task(args: number) {
    ran.push(args);
    if (broken) {
      throw new Error('broken');
    }
  });
  const jobKey = `${prefix}key:task:k`;
  const failed = `${prefix}keyed-failed:failed`;
  const ready = `${prefix}keyed-failed:ready`;
  const failOnce = async () => {
    const worker = createJobWorker({
      backend,
      queues: ['keyed-failed'],
      jobs: [task],
    });
    try {
      await worker.start();
      await vi.waitFor(async () => expect(await redis.zCard(failed)).toBe(1));
    } finally {
      await worker.stop();
    }
  };

  await task.delay(1, { key: 'k' });
  await failOnce();

  expect(await redis.exists(jobKey)).toBe(0);

  // A new job with the key waits, so the failed one stays failed.
  await task.delay(2, { key: 'k' });

  expect(await backend.retryFailedJob('task:k')).toBe(false);
  expect(await backend.retryFailedJobs({ queue: 'keyed-failed' })).toBe(0);
  expect(await redis.zCard(failed)).toBe(1);
  expect(await redis.zCard(ready)).toBe(1);

  // Without the new job, the retried one takes the key, so a new one waits.
  jobsOutOfModel(backend, 'a job and its key deleted by hand');
  await redis.del([ready, jobKey]);

  expect(await backend.retryFailedJob('task:k')).toBe(true);
  expect(await redis.exists(jobKey)).toBe(1);

  await task.delay(3, { key: 'k' });

  expect(await redis.zCard(ready)).toBe(1);

  broken = false;
  const worker = createJobWorker({
    backend,
    queues: ['keyed-failed'],
    jobs: [task],
  });
  try {
    await worker.start();
    await vi.waitFor(() => expect(ran).toEqual([1, 1]));
    await vi.waitFor(async () => expect(await redis.exists(jobKey)).toBe(0));
  } finally {
    await worker.stop();
  }
});

describe('Redis lease fencing', () => {
  test('a stalled worker cannot extend or finish a reclaimed keyed job', async () => {
    const logWarn = vi.spyOn(getLogger('redis-jobs'), 'warn');
    const queue = `fence-succeed-${randomUUID()}`;
    const workerABackend = new RedisJobBackend(redis, {
      keyPrefix: prefix,
      leaseMs: 300,
    });
    const workerBBackend = new RedisJobBackend(redis, {
      keyPrefix: prefix,
      leaseMs: 5000,
    });
    const jobs = createJobs({ queues: [queue], backend: workerABackend });
    const startedA = Promise.withResolvers<void>();
    const releaseA = Promise.withResolvers<void>();
    const startedB = Promise.withResolvers<void>();
    const releaseB = Promise.withResolvers<void>();
    let runs = 0;
    const task = jobs.job(async function fencedTask() {
      const run = ++runs;
      if (run === 1) {
        startedA.resolve();
        await releaseA.promise;
      } else {
        startedB.resolve();
        await releaseB.promise;
      }
    });

    await task.delay(undefined, { key: 'k' });
    const processingKey = `${prefix}${queue}:processing`;
    const locksKey = `${prefix}${queue}:locks`;
    const jobKey = `${prefix}key:fencedTask:k`;

    const workerA = workerABackend.createWorker({
      queues: [queue],
      jobs: [task],
    });
    const workerB = workerBBackend.createWorker({
      queues: [queue],
      jobs: [task],
    });
    const releaseRenew = Promise.withResolvers<void>();
    let evalSpy: ReturnType<typeof vi.spyOn> | undefined;
    try {
      await workerA.start();
      await startedA.promise;

      // Expire worker A's reservation so worker B reclaims the same payload.
      // Hold A's heartbeat renewals until B has claimed the job, so A cannot
      // extend the lease in the window between zAdd and B's first claim.
      const [payload] = await redis.zRange(processingKey, 0, -1);
      const lockIdA = await redis.hGet(locksKey, payload);

      expect(lockIdA).toBeTruthy();

      const originalEvalSha = redis.evalSha.bind(redis);
      evalSpy = vi.spyOn(redis, 'evalSha').mockImplementation(((
        sha,
        options,
      ) => {
        if (options?.keys?.length === 2 && options.arguments?.[2] === lockIdA) {
          return releaseRenew.promise.then(() => originalEvalSha(sha, options));
        }
        return originalEvalSha(sha, options);
      }) as typeof redis.evalSha);

      jobsOutOfModel(workerABackend, 'a lease ended by hand');
      jobsOutOfModel(workerBBackend, 'a lease ended by hand');
      await redis.zAdd(processingKey, {
        score: Date.now() - 1,
        value: payload,
      });

      await workerB.start();
      await startedB.promise;

      const scoreB = await redis.zScore(processingKey, payload);

      expect(scoreB).toBeGreaterThan(Date.now() + 2000);

      // Release A's heartbeats now that B owns the reservation.
      evalSpy.mockRestore();
      releaseRenew.resolve();

      // Worker A's heartbeat notices it lost the reservation and leaves B's lease alone.
      await vi.waitFor(() =>
        expect(logWarn).toHaveBeenCalledWith(
          'job lost its reservation, it can run twice',
          { jobName: 'fencedTask', jobId: 'fencedTask:k' },
        ),
      );

      expect(await redis.zScore(processingKey, payload)).toBe(scoreB);

      // Worker A finishing must not drop B's reservation or free the dedup key.
      releaseA.resolve();
      await workerA.stop();

      expect(await redis.zCard(processingKey)).toBe(1);
      expect(await redis.exists(jobKey)).toBe(1);
      // Key is still held by B, so a duplicate enqueue does nothing.
      expect(
        await workerABackend.enqueue({
          jid: 'fencedTask:k',
          key: 'k',
          jobName: 'fencedTask',
          args: undefined,
          queue,
        }),
      ).toBe(false);

      // Once B finishes, processing, locks, and the dedup key are all cleaned up.
      releaseB.resolve();
      await vi.waitFor(async () =>
        expect(await redis.zCard(processingKey)).toBe(0),
      );

      expect(await redis.exists(locksKey)).toBe(0);
      expect(await redis.exists(jobKey)).toBe(0);
      // Warning was logged once (heartbeat already cleared itself).
      expect(logWarn).toHaveBeenCalledTimes(1);
    } finally {
      evalSpy?.mockRestore();
      releaseRenew.resolve();
      releaseA.resolve();
      releaseB.resolve();
      await Promise.all([workerA.stop(), workerB.stop()]);
    }
  });

  test('a stalled worker that fails after reclaim does not fail the job or free its key', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const logWarn = vi.spyOn(getLogger('redis-jobs'), 'warn');
    const queue = `fence-fail-${randomUUID()}`;
    const longLease = new RedisJobBackend(redis, {
      keyPrefix: prefix,
      leaseMs: 60_000,
    });
    const jobs = createJobs({ queues: [queue], backend: longLease });
    const startedA = Promise.withResolvers<void>();
    const releaseA = Promise.withResolvers<void>();
    const startedB = Promise.withResolvers<void>();
    const releaseB = Promise.withResolvers<void>();
    let runs = 0;
    const task = jobs.job({ retry: 0 }, async function failingFenced() {
      const run = ++runs;
      if (run === 1) {
        startedA.resolve();
        await releaseA.promise;
        throw new Error('stale worker failed');
      }
      startedB.resolve();
      await releaseB.promise;
    });

    await task.delay(undefined, { key: 'k' });
    const processingKey = `${prefix}${queue}:processing`;
    const locksKey = `${prefix}${queue}:locks`;
    const failedKey = `${prefix}${queue}:failed`;
    const jobKey = `${prefix}key:failingFenced:k`;

    const workerA = longLease.createWorker({ queues: [queue], jobs: [task] });
    const workerB = longLease.createWorker({ queues: [queue], jobs: [task] });
    try {
      await workerA.start();
      await startedA.promise;

      const [payload] = await redis.zRange(processingKey, 0, -1);
      jobsOutOfModel(longLease, 'a lease ended by hand');
      await redis.zAdd(processingKey, {
        score: Date.now() - 1,
        value: payload,
      });

      await workerB.start();
      await startedB.promise;

      // Worker A fails without heartbeat firing first; finish must be a fenced no-op.
      releaseA.resolve();
      await workerA.stop();

      expect(logWarn).toHaveBeenCalledWith(
        'job lost its reservation, it can run twice',
        { jobName: 'failingFenced', jobId: 'failingFenced:k' },
      );
      expect(await redis.zCard(processingKey)).toBe(1);
      expect(await redis.zCard(`${prefix}${queue}:scheduled`)).toBe(0);
      expect(await redis.zCard(failedKey)).toBe(0);
      expect(await redis.exists(jobKey)).toBe(1);

      releaseB.resolve();
      await vi.waitFor(async () =>
        expect(await redis.zCard(processingKey)).toBe(0),
      );

      expect(await redis.zCard(failedKey)).toBe(0);
      expect(await redis.exists(locksKey)).toBe(0);
      expect(await redis.exists(jobKey)).toBe(0);
    } finally {
      releaseA.resolve();
      releaseB.resolve();
      await Promise.all([workerA.stop(), workerB.stop()]);
    }
  });

  test('a stalled worker that succeeds without heartbeat detects lost reservation on finish', async () => {
    const logWarn = vi.spyOn(getLogger('redis-jobs'), 'warn');
    const queue = `fence-finish-${randomUUID()}`;
    const longLease = new RedisJobBackend(redis, {
      keyPrefix: prefix,
      leaseMs: 60_000,
    });
    const jobs = createJobs({ queues: [queue], backend: longLease });
    const startedA = Promise.withResolvers<void>();
    const releaseA = Promise.withResolvers<void>();
    const startedB = Promise.withResolvers<void>();
    const releaseB = Promise.withResolvers<void>();
    let runs = 0;
    const task = jobs.job(async function quietFenced() {
      const run = ++runs;
      if (run === 1) {
        startedA.resolve();
        await releaseA.promise;
      } else {
        startedB.resolve();
        await releaseB.promise;
      }
    });

    await task.delay();
    const processingKey = `${prefix}${queue}:processing`;
    const locksKey = `${prefix}${queue}:locks`;

    const workerA = longLease.createWorker({ queues: [queue], jobs: [task] });
    const workerB = longLease.createWorker({ queues: [queue], jobs: [task] });
    try {
      await workerA.start();
      await startedA.promise;

      const [payload] = await redis.zRange(processingKey, 0, -1);
      jobsOutOfModel(longLease, 'a lease ended by hand');
      await redis.zAdd(processingKey, {
        score: Date.now() - 1,
        value: payload,
      });

      await workerB.start();
      await startedB.promise;

      releaseA.resolve();
      await workerA.stop();

      expect(logWarn).toHaveBeenCalledWith(
        'job lost its reservation, it can run twice',
        expect.objectContaining({ jobName: 'quietFenced' }),
      );
      expect(await redis.zCard(processingKey)).toBe(1);

      releaseB.resolve();
      await vi.waitFor(async () =>
        expect(await redis.zCard(processingKey)).toBe(0),
      );

      expect(await redis.exists(locksKey)).toBe(0);
    } finally {
      releaseA.resolve();
      releaseB.resolve();
      await Promise.all([workerA.stop(), workerB.stop()]);
    }
  });

  test('cleans up an orphaned lock entry if an older worker finished the job', async () => {
    const logWarn = vi.spyOn(getLogger('redis-jobs'), 'warn');
    const queue = `fence-legacy-${randomUUID()}`;
    const shortLease = new RedisJobBackend(redis, {
      keyPrefix: prefix,
      leaseMs: 120,
    });
    const jobs = createJobs({ queues: [queue], backend: shortLease });
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const task = jobs.job(async function legacyTask() {
      started.resolve();
      await release.promise;
    });

    await task.delay();
    const processingKey = `${prefix}${queue}:processing`;
    const locksKey = `${prefix}${queue}:locks`;

    const worker = shortLease.createWorker({ queues: [queue], jobs: [task] });
    try {
      await worker.start();
      await started.promise;

      // Simulate an older worker removing the job from processing without HDEL locks.
      const [payload] = await redis.zRange(processingKey, 0, -1);
      jobsOutOfModel(shortLease, 'a job removed by hand');
      await redis.zRem(processingKey, payload);

      await vi.waitFor(() =>
        expect(logWarn).toHaveBeenCalledWith(
          'job lost its reservation, it can run twice',
          expect.objectContaining({ jobName: 'legacyTask' }),
        ),
      );

      expect(await redis.exists(locksKey)).toBe(0);
    } finally {
      release.resolve();
      await worker.stop();
    }
  });

  test('finish cleans up an orphaned lock entry if an older worker finished before heartbeat', async () => {
    const logWarn = vi.spyOn(getLogger('redis-jobs'), 'warn');
    const queue = `fence-legacy-finish-${randomUUID()}`;
    const longLease = new RedisJobBackend(redis, {
      keyPrefix: prefix,
      leaseMs: 60_000,
    });
    const jobs = createJobs({ queues: [queue], backend: longLease });
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const task = jobs.job(async function legacyFinishTask() {
      started.resolve();
      await release.promise;
    });

    await task.delay();
    const processingKey = `${prefix}${queue}:processing`;
    const locksKey = `${prefix}${queue}:locks`;

    const worker = longLease.createWorker({ queues: [queue], jobs: [task] });
    try {
      await worker.start();
      await started.promise;

      const [payload] = await redis.zRange(processingKey, 0, -1);
      jobsOutOfModel(longLease, 'a job removed by hand');
      await redis.zRem(processingKey, payload);

      release.resolve();
      await worker.stop();

      expect(logWarn).toHaveBeenCalledWith(
        'job lost its reservation, it can run twice',
        expect.objectContaining({ jobName: 'legacyFinishTask' }),
      );
      expect(await redis.exists(locksKey)).toBe(0);
    } finally {
      release.resolve();
      await worker.stop();
    }
  });
});

// The steps, for the trace check in specs/jobs
test.skipIf(process.env.JOBS_TRACE_DIR)(
  'a Redis backend publishes no steps without a subscriber',
  async () => {
    const publish = vi.spyOn(redisJobsTraceChannel, 'publish');
    const jobs = createJobs({ queues: [`no-trace-${randomUUID()}`], backend });
    await jobs.job(async function task() {}).delay();

    expect(publish).not.toHaveBeenCalled();
  },
);

test('a Redis backend publishes its steps, with its workers before each', async () => {
  const events: RedisJobsTraceEvent[] = [];
  const collect = (message: unknown) => {
    events.push(message as RedisJobsTraceEvent);
  };
  diagnosticsChannel.subscribe(redisJobsTraceChannel.name, collect);
  onTestFinished(() => {
    diagnosticsChannel.unsubscribe(redisJobsTraceChannel.name, collect);
  });
  const queue = `trace-${randomUUID()}`;
  const traced = new RedisJobBackend(redis, { keyPrefix: prefix });
  const jobs = createJobs({ queues: [queue], backend: traced });
  const ran = vi.fn();
  const task = jobs.job(async function task() {
    ran();
  });
  const id = await task.delay();
  const worker = traced.createWorker({ queues: [queue], jobs: [task] });
  try {
    await worker.start();
    await vi.waitFor(() => expect(ran).toHaveBeenCalledOnce());
  } finally {
    await worker.stop();
  }

  const steps = events.filter((event) => event.source === traced);

  expect(steps.slice(0, 5)).toEqual([
    expect.objectContaining({ step: 'enqueue', job: id, added: true }),
    expect.objectContaining({ step: 'publish', queue }),
    expect.objectContaining({ step: 'start', worker: 0, queues: [queue] }),
    expect.objectContaining({
      step: 'claimStart',
      state: {
        workers: [
          {
            worker: 0,
            running: true,
            phase: 'loop',
            timer: 'none',
            jobsChanged: false,
            listening: false,
            inFlight: 0,
          },
        ],
      },
    }),
    expect.objectContaining({
      step: 'claimed',
      job: {
        run: 0,
        job: id,
        attempts: 0,
        registered: true,
        claimedAt: expect.any(Number),
        leaseEnds: expect.any(Number),
      },
    }),
  ]);

  // The default lease, from the time the claim gave Redis
  const { job: claimed } = steps[4] as {
    job: { claimedAt: number; leaseEnds: number };
  };

  expect(claimed.leaseEnds - claimed.claimedAt).toBe(30_000);
  expect(steps).toContainEqual(
    expect.objectContaining({ step: 'finish', run: 0, applied: true }),
  );
  // A claim that runs can still return after it
  expect(steps).toContainEqual(
    expect.objectContaining({ step: 'stop', worker: 0 }),
  );
});
