import { randomUUID } from 'node:crypto';

import { config } from '@devmoods/config';

import { useJobId } from '../context.js';
import { createJobWorker, createJobs } from '../jobs.js';
import { RedisJobBackend } from '../redis-jobs.js';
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
  const worker = await createJobWorker({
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
  const [payload] = await redis.zRange(readyKey, 0, -1);
  await redis.zRem(readyKey, payload);
  await redis.zAdd(processingKey, { score: Date.now() - 1, value: payload });

  const worker = await createJobWorker({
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
  const worker = await createJobWorker({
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
  const missingWorker = await createJobWorker({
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
    .spyOn(redis, 'eval')
    .mockRejectedValueOnce(new Error('transient'));
  const worker = await createJobWorker({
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
  const shortLeaseBackend = new RedisJobBackend(redis, {
    keyPrefix: prefix,
    leaseMs: 60,
  });
  const jobs = createJobs({
    queues: ['heartbeat'],
    backend: shortLeaseBackend,
  });
  const task = jobs.job(async function heartbeat() {
    await new Promise((resolve) => setTimeout(resolve, 120));
  });
  await task.delay();
  const zAddSpy = vi
    .spyOn(redis, 'zAdd')
    .mockRejectedValueOnce(new Error('heartbeat failure'));
  const worker = await createJobWorker({
    backend: shortLeaseBackend,
    queues: ['heartbeat'],
    jobs: [task],
  });
  try {
    await worker.start();
    await vi.waitFor(async () => {
      expect(await redis.zCard(`${prefix}heartbeat:processing`)).toBe(0);
      expect(zAddSpy).toHaveBeenCalled();
    });
  } finally {
    await worker.stop();
    zAddSpy.mockRestore();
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
  const evalSpy = vi.spyOn(redis, 'eval').mockImplementationOnce(
    () =>
      new Promise((_resolve, reject) => {
        rejectClaim = reject;
        claimStarted.resolve();
      }) as ReturnType<typeof redis.eval>,
  );
  const worker = await createJobWorker({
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
