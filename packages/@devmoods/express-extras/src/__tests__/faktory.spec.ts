import { randomUUID } from 'node:crypto';

import { type FaktoryControl } from 'faktory-worker';

import { useJobId } from '../context.js';
import {
  createFaktoryWorker,
  createJobWorker,
  createJobs,
  FaktoryJobBackend,
} from '../faktory.js';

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

  const worker = await createFaktoryWorker({
    queues: [queue],
    jobs: [ping],
    jobContext: { foo: 'bar' },
  });
  await worker.start();

  const jobId = await ping.delay({});

  await promise;
  expect(fn).toHaveBeenCalledWith(jobId);
  expect(contextFn).toHaveBeenCalledWith({ foo: 'bar' });

  await worker.stop();
});

test('faktory worker work error', async () => {
  const exit = vi
    .spyOn(process, 'exit')
    // @ts-expect-error issues with mock
    .mockImplementation(() => {});

  const jobs = createJobs({ queues: ['test'] });

  const fn = vi.fn();
  const ping = jobs.job(fn);

  const worker = await createFaktoryWorker({
    queues: ['test'],
    jobs: [ping],
    faktory: () =>
      ({
        register: vi.fn(),
        connect: vi.fn().mockRejectedValue(new Error('Failed to connect')),
        stop: vi.fn(),
      }) as unknown as FaktoryControl,
  });

  await worker.start();

  expect(exit).toHaveBeenCalledWith(1);
  expect(fn).not.toHaveBeenCalled();

  await worker.stop();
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

test('faktory closes the client when job submission fails', async () => {
  const pushError = new Error('Failed to push');
  const close = vi.fn().mockRejectedValue(new Error('Failed to close'));
  const push = vi.fn().mockRejectedValue(pushError);
  const jobs = createJobs({
    queues: ['test'],
    // oxlint-disable-next-line typescript/no-deprecated -- covers the deprecated `faktory` option, still supported until it is removed
    faktory: () =>
      ({
        connect: vi.fn().mockResolvedValue({
          job: vi.fn().mockReturnValue({ push }),
          close,
        }),
      }) as unknown as FaktoryControl,
  });

  const ping = jobs.job(function ping() {});

  await expect(ping.delay({})).rejects.toBe(pushError);
  expect(close).toHaveBeenCalledOnce();
});

test('faktory reports a client close failure after job submission', async () => {
  const closeError = new Error('Failed to close');
  const close = vi.fn().mockRejectedValue(closeError);
  const jobs = createJobs({
    queues: ['test'],
    // oxlint-disable-next-line typescript/no-deprecated -- covers the deprecated `faktory` option, still supported until it is removed
    faktory: () =>
      ({
        connect: vi.fn().mockResolvedValue({
          job: vi.fn().mockReturnValue({ push: vi.fn() }),
          close,
        }),
      }) as unknown as FaktoryControl,
  });

  const ping = jobs.job(function ping() {});

  await expect(ping.delay({})).rejects.toBe(closeError);
  expect(close).toHaveBeenCalledOnce();
});

test('generic worker API accepts a Faktory backend', async () => {
  const stop = vi.fn();
  const backend = new FaktoryJobBackend({
    faktory: () => ({ register: vi.fn(), stop }) as unknown as FaktoryControl,
  });
  const worker = await createJobWorker({ backend, queues: [], jobs: [] });
  await worker.stop();
  expect(stop).toHaveBeenCalledOnce();
});
