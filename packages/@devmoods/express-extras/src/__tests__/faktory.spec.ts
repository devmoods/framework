import { randomUUID } from 'node:crypto';

import { metrics } from '@devmoods/observability';
import { type FaktoryControl, type MiddlewareContext } from 'faktory-worker';

import { useJobId } from '../context.js';
import {
  createFaktoryWorker,
  createJobWorker,
  createJobs,
  FaktoryJobBackend,
  PermanentJobError,
} from '../faktory.js';
import { getLogger } from '../logger.js';
import { resources, withResources } from '../resources.js';

test('faktory', async () => {
  const jobs = createJobs({ queues: ['test'] });
  let executionCount = 0;
  const send = jobs.job(async function send() {
    executionCount++;
    return 1;
  });

  expect(await send.execute(undefined, {})).toEqual(1);
  expect(await send.delay(undefined)).toBeDefined();
  expect(executionCount).toEqual(1);
});

test('faktory: job options', async () => {
  let executionCount = 0;
  const jobs = createJobs({ queues: ['test'] });
  const send = jobs.job(
    {
      retry: 1,
      priority: 5,
      // @ts-expect-error example is not in queues
      queue: 'example',
    },
    async function send() {
      executionCount++;
      return 1;
    },
  );

  expect(await send.execute(undefined, {})).toEqual(1);
  expect(await send.delay(undefined)).toBeDefined();
  expect(executionCount).toEqual(1);
  expect(send.options).toEqual({
    retry: 1,
    priority: 5,
    queue: 'example',
  });
});

test('faktory: invalid job fn', () => {
  const jobs = createJobs({ queues: ['example'] });

  expect(() => jobs.job({}, undefined)).toThrow(
    'job() must get a function as the first or second argument',
  );
});

test('faktory: execute error', async () => {
  const jobs = createJobs({ queues: ['test'] });
  const send = jobs.job(async function foo() {
    throw new Error();
  });

  await expect(send.execute(undefined, {})).rejects.toThrow();
});

test('faktory: job without name should fail', async () => {
  const jobs = createJobs({ queues: ['test'] });

  expect(() => jobs.job(async () => {})).toThrow(
    'Can not create job without a name',
  );
});

// stop() waits for the worker's blocking FETCH, which Faktory can hold open
// for about 5 seconds when the queue is empty.
test('faktory worker', { timeout: 15_000 }, async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const distribution = vi.spyOn(metrics, 'distribution');

  const fn = vi.fn();
  const contextFn = vi.fn();
  // Own queue, so jobs left by other runs or checkouts on the same server are not picked up.
  const queue = `test-${randomUUID()}`;
  const jobs = createJobs<string, { foo: 'baz' }>({ queues: [queue] });

  let resolve: (value: unknown) => void;
  const promise = new Promise((_resolve) => {
    resolve = _resolve;
  });

  const ping = jobs.job(async function ping(args, context) {
    // oxlint-disable-next-line eslint-plugin-react-hooks/rules-of-hooks
    const jobId = useJobId();
    fn(jobId);
    contextFn(context);
    resolve(jobId);
  });

  const worker = createFaktoryWorker({
    queues: [queue],
    jobs: [ping],
    jobContext: { foo: 'bar' },
  });
  await worker.start();

  const jobId = await ping.delay({});

  await promise;

  expect(fn).toHaveBeenCalledWith(jobId);
  expect(contextFn).toHaveBeenCalledWith({ foo: 'bar' });
  // The server sets enqueued_at, so the lag is known.
  expect(distribution).toHaveBeenCalledWith(
    'job_lag_seconds',
    expect.any(Number),
    { job: 'ping', queue },
  );

  await vi.waitFor(() =>
    expect(distribution).toHaveBeenCalledWith(
      'job_duration_seconds',
      expect.any(Number),
      { job: 'ping', queue, outcome: 'succeeded' },
    ),
  );

  await worker.stop();
});

test('faktory worker records how runs end, as the server retries them', async () => {
  const distribution = vi.spyOn(metrics, 'distribution');
  const use = vi.fn();
  const worker = createFaktoryWorker({
    queues: ['test'],
    jobs: [],
    faktory: () =>
      ({
        register: vi.fn(),
        use,
        work: vi.fn(),
        stop: vi.fn(),
      }) as unknown as FaktoryControl,
  });
  await worker.start();
  await worker.start();

  expect(use).toHaveBeenCalledOnce();

  const [middleware] = use.mock.calls[0] as [
    (ctx: MiddlewareContext, next: () => Promise<void>) => Promise<void>,
  ];
  const run = async (job: Record<string, unknown>, error?: Error) => {
    const ctx = {
      job: { jid: 'j', jobtype: 'ping', queue: 'test', ...job },
    } as unknown as MiddlewareContext;
    await middleware(ctx, async () => {
      if (error) {
        throw error;
      }
    }).catch(() => {});
    return distribution.mock.calls.at(-1);
  };
  const failure = new Error('failed');
  const outcome = async (job: Record<string, unknown>) =>
    (await run(job, failure))?.[2]?.outcome;

  expect(await run({ retry: 25 })).toEqual([
    'job_duration_seconds',
    expect.any(Number),
    { job: 'ping', queue: 'test', outcome: 'succeeded' },
  ]);
  // No enqueued_at, so no lag.
  expect(distribution).toHaveBeenCalledOnce();
  // The first failure has retry_count 0, the next ones one more.
  expect(await outcome({ retry: 2 })).toBe('retried');
  expect(await outcome({ retry: 2, failure: { retry_count: 0 } })).toBe(
    'retried',
  );
  expect(await outcome({ retry: 2, failure: { retry_count: 1 } })).toBe(
    'failed',
  );
  expect(await outcome({ retry: 2, failure: {} })).toBe('retried');
  expect(await outcome({})).toBe('retried');
  expect(await outcome({ retry: 0 })).toBe('failed');
  expect(await outcome({ retry: -1 })).toBe('failed');

  const logError = vi.spyOn(getLogger('faktory'), 'error');
  const permanent = new PermanentJobError('No such mailbox');

  expect((await run({ retry: 2 }, permanent))?.[2]?.outcome).toBe('retried');
  expect(logError).toHaveBeenCalledExactlyOnceWith(permanent, 'job failed', {
    jobName: 'ping',
    jobId: 'j',
  });

  distribution.mockClear();
  await run({
    retry: 25,
    enqueued_at: new Date(Date.now() - 60_000).toISOString(),
  });

  expect(distribution.mock.calls[0]).toEqual([
    'job_lag_seconds',
    expect.closeTo(60, -1),
    { job: 'ping', queue: 'test' },
  ]);

  distribution.mockClear();
  await run({ retry: 25, enqueued_at: 'not a date' });

  expect(distribution.mock.calls.map(([metric]) => metric)).toEqual([
    'job_duration_seconds',
  ]);

  await worker.stop();
});

test('faktory worker work error rejects start(), and start() can run again', async () => {
  const exit = vi
    .spyOn(process, 'exit')
    .mockImplementation((() => {}) as never);
  const sigtermBefore = process.listenerCount('SIGTERM');
  const sigintBefore = process.listenerCount('SIGINT');
  const jobs = createJobs({ queues: ['test'] });
  const fn = vi.fn();
  const ping = jobs.job(fn);
  const connectError = new Error('Failed to connect');
  const work = vi
    .fn()
    .mockRejectedValueOnce(connectError)
    .mockResolvedValueOnce(undefined);
  const stop = vi.fn().mockResolvedValue(undefined);

  const worker = createFaktoryWorker({
    queues: ['test'],
    jobs: [ping],
    faktory: () =>
      ({
        register: vi.fn(),
        use: vi.fn(),
        work,
        stop,
      }) as unknown as FaktoryControl,
  });

  await expect(worker.start()).rejects.toBe(connectError);
  expect(exit).not.toHaveBeenCalled();
  expect(fn).not.toHaveBeenCalled();
  // The failed start() leaves no signal listeners.
  expect(process.listenerCount('SIGTERM')).toBe(sigtermBefore);
  expect(process.listenerCount('SIGINT')).toBe(sigintBefore);
  // Older faktory-worker versions keep the client of a failed work().
  expect(stop).toHaveBeenCalledOnce();

  await worker.start();

  expect(work).toHaveBeenCalledTimes(2);
  expect(process.listenerCount('SIGTERM')).toBe(sigtermBefore + 1);

  await worker.stop();

  expect(process.listenerCount('SIGTERM')).toBe(sigtermBefore);
});

test('a faktory worker that fails to start stops the resources that started', async () => {
  const exit = vi
    .spyOn(process, 'exit')
    .mockImplementation((() => {}) as never);
  vi.spyOn(getLogger('resources'), 'error').mockImplementation(() => {});
  const faktoryError = vi
    .spyOn(getLogger('faktory'), 'error')
    .mockImplementation(() => {});
  const connectError = new Error('Failed to connect');
  const stopError = new Error('Failed to stop');
  const worker = createFaktoryWorker({
    queues: ['test'],
    jobs: [],
    faktory: () =>
      ({
        register: vi.fn(),
        use: vi.fn(),
        work: vi.fn().mockRejectedValue(connectError),
        stop: vi.fn().mockRejectedValue(stopError),
      }) as unknown as FaktoryControl,
  });
  const events: string[] = [];
  const db = {
    name: 'db',
    start: () => void events.push('db start'),
    stop: () => void events.push('db stop'),
  };
  const fn = vi.fn();

  await expect(withResources([db, resources.worker(worker)], fn)).rejects.toBe(
    connectError,
  );
  expect(events).toEqual(['db start', 'db stop']);
  // A failed stop() is logged, and start() rejects with the error of work().
  expect(faktoryError).toHaveBeenCalledWith(
    stopError,
    'failed to stop faktory after a failed start',
  );
  expect(fn).not.toHaveBeenCalled();
  expect(exit).not.toHaveBeenCalled();
});

test('faktory fail to submit job', async () => {
  const jobs = createJobs({
    queues: ['test'],
    // oxlint-disable-next-line typescript/no-deprecated -- covers the deprecated `faktory` option, still supported until it is removed
    faktory: () =>
      ({
        connect: vi.fn().mockRejectedValue(new Error('Failed to connect')),
      }) as unknown as FaktoryControl,
  });

  const fn = vi.fn();
  const ping = jobs.job(fn);

  await expect(ping.delay({})).rejects.toThrow('Failed to connect');
  expect(fn).not.toHaveBeenCalled();
});

function fakeFaktory({
  push = vi.fn().mockResolvedValue(undefined),
  close = vi.fn().mockResolvedValue(undefined),
}: { push?: () => Promise<unknown>; close?: () => Promise<unknown> } = {}) {
  const connect = vi.fn().mockResolvedValue({
    job: vi.fn().mockReturnValue({ push }),
    close,
  });
  const faktory = () => ({ connect }) as unknown as FaktoryControl;
  return { faktory, connect, push, close };
}

const job = (jid: string) => ({
  jid,
  jobName: 'ping',
  args: {},
  queue: 'test',
});

test('faktory backend adds jobs with one client, and closes it when idle', async () => {
  const { faktory, connect, close, push } = fakeFaktory();
  const backend = new FaktoryJobBackend({ faktory, keepAliveMs: 20 });

  await Promise.all([backend.enqueue(job('a')), backend.enqueue(job('b'))]);
  await backend.enqueue(job('c'));

  expect(connect).toHaveBeenCalledOnce();
  expect(push).toHaveBeenCalledTimes(3);
  expect(close).not.toHaveBeenCalled();

  await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
  await backend.enqueue(job('d'));

  expect(connect).toHaveBeenCalledTimes(2);

  await backend.close();

  expect(close).toHaveBeenCalledTimes(2);

  // Nothing open now.
  await backend.close();

  expect(close).toHaveBeenCalledTimes(2);
});

test('faktory backend keeps the client when a push fails', async () => {
  const pushError = new Error('Failed to push');
  const { faktory, connect, close } = fakeFaktory({
    push: vi.fn().mockRejectedValueOnce(pushError).mockResolvedValue(undefined),
  });
  const backend = new FaktoryJobBackend({ faktory });

  await expect(backend.enqueue(job('a'))).rejects.toBe(pushError);

  await backend.enqueue(job('b'));

  expect(connect).toHaveBeenCalledOnce();

  await backend.close();

  expect(close).toHaveBeenCalledOnce();
});

test('faktory backend connects again after a failed connect', async () => {
  const { faktory, connect, push } = fakeFaktory();
  connect.mockRejectedValueOnce(new Error('Failed to connect'));
  const backend = new FaktoryJobBackend({ faktory, keepAliveMs: 0 });

  await expect(
    Promise.all([backend.enqueue(job('a')), backend.enqueue(job('b'))]),
  ).rejects.toThrow('Failed to connect');

  await backend.close();
  await backend.enqueue(job('c'));

  expect(connect).toHaveBeenCalledTimes(2);
  expect(push).toHaveBeenCalledOnce();

  await backend.close();
});

test('faktory backend can close while it connects', async () => {
  const { faktory, connect } = fakeFaktory();
  const connecting = Promise.withResolvers<never>();
  connect.mockReturnValueOnce(connecting.promise);
  const backend = new FaktoryJobBackend({ faktory });

  const enqueue = backend.enqueue(job('a'));
  const closed = backend.close();
  connecting.reject(new Error('Failed to connect'));

  await expect(enqueue).rejects.toThrow('Failed to connect');

  await closed;

  await backend.enqueue(job('b'));

  expect(connect).toHaveBeenCalledTimes(2);

  await backend.close();
});

test('faktory backend logs a client close failure', async () => {
  const closeError = new Error('Failed to close');
  const logError = vi.spyOn(getLogger('faktory'), 'error');
  const { faktory } = fakeFaktory({
    close: vi.fn().mockRejectedValue(closeError),
  });
  const backend = new FaktoryJobBackend({ faktory, keepAliveMs: 0 });

  await backend.enqueue(job('a'));
  await vi.waitFor(() =>
    expect(logError).toHaveBeenCalledWith(
      closeError,
      'failed to close faktory client',
    ),
  );
});

test.each([-1, Number.NaN, Number.POSITIVE_INFINITY])(
  'faktory backend rejects keepAliveMs %s',
  (keepAliveMs) => {
    expect(() => new FaktoryJobBackend({ keepAliveMs })).toThrow(
      'keepAliveMs must be a non-negative finite number',
    );
  },
);

test('generic worker API accepts a Faktory backend', async () => {
  const stop = vi.fn();
  const backend = new FaktoryJobBackend({
    faktory: () => ({ register: vi.fn(), stop }) as unknown as FaktoryControl,
  });
  const worker = createJobWorker({ backend, queues: [], jobs: [] });
  await worker.stop();

  expect(stop).toHaveBeenCalledOnce();
});

test('createJobs handles undefined queue option, missing queue, and circular args on error', async () => {
  const enqueue = vi.fn().mockResolvedValue(undefined);
  const backend = { enqueue, createWorker: vi.fn() };
  const jobs = createJobs({ queues: ['default'], backend });

  const task = jobs.job(
    { queue: undefined, retry: 2 },
    async function task() {},
  );
  await task.delay({ ok: true } as any);

  expect(enqueue).toHaveBeenCalledWith(
    expect.objectContaining({ queue: 'default', retry: 2 }),
  );

  const noQueueJobs = createJobs({ queues: [], backend });
  const orphan = noQueueJobs.job(async function orphan() {});

  await expect(orphan.delay()).rejects.toThrow('Job "orphan" requires a queue');

  // Circular args must not mask the original enqueue failure
  const enqueueError = new Error('backend unavailable');
  enqueue.mockRejectedValueOnce(enqueueError);
  const circular: Record<string, unknown> = {};
  circular.self = circular;

  await expect(task.delay(circular)).rejects.toBe(enqueueError);
});

test('createFaktoryWorker ignores null jobs, adds signal listeners on start and removes them on stop, and registers middleware once', async () => {
  const sigtermBefore = process.listenerCount('SIGTERM');
  const sigintBefore = process.listenerCount('SIGINT');
  const use = vi.fn();
  const work = vi.fn().mockResolvedValue(undefined);
  const stop = vi.fn().mockResolvedValue(undefined);

  const worker = createFaktoryWorker({
    queues: ['test'],
    jobs: [null, undefined],
    faktory: () =>
      ({
        register: vi.fn(),
        use,
        work,
        stop,
      }) as unknown as FaktoryControl,
  });

  // Creating the worker adds no listeners, only start() does.
  expect(process.listenerCount('SIGTERM')).toBe(sigtermBefore);
  expect(process.listenerCount('SIGINT')).toBe(sigintBefore);

  await worker.start();
  await worker.start();

  expect(use).toHaveBeenCalledTimes(1);
  // A second start() does not add them twice.
  expect(process.listenerCount('SIGTERM')).toBe(sigtermBefore + 1);
  expect(process.listenerCount('SIGINT')).toBe(sigintBefore + 1);

  await worker.stop();

  expect(process.listenerCount('SIGTERM')).toBe(sigtermBefore);
  expect(process.listenerCount('SIGINT')).toBe(sigintBefore);
});

test('faktory backend does not take a job key, and does not connect', async () => {
  const { faktory, connect } = fakeFaktory();
  const backend = new FaktoryJobBackend({ faktory });
  const jobs = createJobs({ queues: ['test'], backend });
  const ping = jobs.job(async function ping() {});
  vi.spyOn(console, 'error').mockImplementation(() => {});

  await expect(ping.delay(undefined, { key: 'one' })).rejects.toThrow(
    'FaktoryJobBackend does not support job keys',
  );
  expect(connect).not.toHaveBeenCalled();
});

test('delay() checks the job key before it adds the job', async () => {
  const { faktory, connect } = fakeFaktory();
  const backend = new FaktoryJobBackend({ faktory });
  const jobs = createJobs({ queues: ['test'], backend });
  const ping = jobs.job(async function ping() {});
  const message = 'Job key must be a string of 1 to 1000 bytes';

  await expect(ping.delay(undefined, { key: '' })).rejects.toThrow(message);
  // 1002 bytes in 501 characters.
  await expect(ping.delay(undefined, { key: 'ø'.repeat(501) })).rejects.toThrow(
    message,
  );
  await expect(
    // @ts-expect-error a key is a string
    ping.delay(undefined, { key: 1 }),
  ).rejects.toThrow(message);
  expect(connect).not.toHaveBeenCalled();

  // Without a key, the options change nothing.
  expect(await ping.delay(undefined, {})).toMatch(/^[0-9a-f-]{36}$/);

  await backend.close();
});

test('delay() options replace the options of the job definition', async () => {
  const enqueue = vi.fn().mockResolvedValue(undefined);
  const backend = { enqueue, createWorker: vi.fn() };
  const jobs = createJobs({ queues: ['one', 'two'], backend });
  const remind = jobs.job<string>(
    { priority: 1, retry: 3 },
    async function remind() {},
  );
  const ping = jobs.job(async function ping() {});
  const at = new Date('2030-01-01T12:00:00Z');

  await remind.delay('a', { at, priority: 10, queue: 'two' });
  // `undefined` keeps the option of the job definition.
  await remind.delay('b', {
    at: undefined,
    priority: undefined,
    retry: undefined,
    queue: undefined,
  });
  await remind.delay('c', { retry: 0, priority: 0 });
  await ping.delay(undefined, { at: '2030-01-01T12:00:00Z' });

  await expect(
    // @ts-expect-error not one of the queues
    ping.delay(undefined, { queue: 'three' }),
  ).rejects.toThrow(
    'Job "ping" got queue "three", which is not one of the queues',
  );
  expect(enqueue).toHaveBeenCalledTimes(4);

  const jobOf = (call: number) => {
    const { jid: _jid, ...submission } = enqueue.mock.calls[call]![0];
    return submission;
  };

  expect(jobOf(0)).toEqual({
    jobName: 'remind',
    args: 'a',
    key: undefined,
    queue: 'two',
    at,
    priority: 10,
    retry: 3,
  });
  expect(jobOf(1)).toEqual({
    jobName: 'remind',
    args: 'b',
    key: undefined,
    queue: 'one',
    priority: 1,
    retry: 3,
  });
  expect(jobOf(2)).toMatchObject({ priority: 0, retry: 0 });
  expect(jobOf(3)).toEqual({
    jobName: 'ping',
    args: undefined,
    key: undefined,
    queue: 'one',
    at: '2030-01-01T12:00:00Z',
  });
  // The definition is the same for the next call.
  expect(remind.options).toEqual({ priority: 1, retry: 3 });
});

test('faktory backend adds a job with the options of delay()', async () => {
  const { faktory, connect } = fakeFaktory();
  const backend = new FaktoryJobBackend({ faktory });
  const jobs = createJobs({ queues: ['test'], backend });
  const ping = jobs.job(async function ping() {});

  await ping.delay(undefined, {
    at: new Date('2030-01-01T12:00:00Z'),
    priority: 9,
    retry: 2,
  });
  const client = await connect.mock.results[0]!.value;

  expect(client.job).toHaveBeenCalledWith('ping', undefined);
  expect(client.job.mock.results[0].value).toMatchObject({
    at: new Date('2030-01-01T12:00:00Z'),
    priority: 9,
    retry: 2,
    queue: 'test',
  });

  await backend.close();
});
