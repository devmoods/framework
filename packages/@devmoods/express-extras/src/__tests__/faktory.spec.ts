import { type FaktoryControl } from 'faktory-worker';

import { useJobId } from '../context.js';
import { createFaktoryWorker, createJobs } from '../faktory.js';

test('faktory', async () => {
  const jobs = createJobs({ queueName: 'test' });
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
  const jobs = createJobs({ queueName: 'test' });
  const send = jobs.job(
    {
      retry: 1,
      priority: 5,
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
  });
});

test('faktory: invalid job fn', () => {
  const jobs = createJobs({ queueName: 'example' });
  expect(() => jobs.job({}, undefined)).toThrowError(
    'job() must get a function as the first or second argument',
  );
});

test('faktory: execute error', async () => {
  const jobs = createJobs({ queueName: 'test' });
  const send = jobs.job(async function foo() {
    throw new Error();
  });

  await expect(send.execute(undefined, {})).rejects.toThrow();
});

test('faktory: job without name should fail', async () => {
  const jobs = createJobs({ queueName: 'test' });

  expect(() => jobs.job(async () => {})).toThrowError(
    'Can not create job without a name',
  );
});

test('faktory worker', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});

  const fn = vi.fn();
  const contextFn = vi.fn();
  const jobs = createJobs<{ foo: 'baz' }>({ queueName: 'test' });

  let resolve: (value: unknown) => void;
  const promise = new Promise((_resolve) => {
    resolve = _resolve;
  });

  const ping = jobs.job(async function ping(args, context) {
    const jobId = useJobId();
    fn(jobId);
    contextFn(context);
    resolve(jobId);
  });

  const worker = await createFaktoryWorker({
    queueName: 'test',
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

  const jobs = createJobs({ queueName: 'test' });

  const fn = vi.fn();
  const ping = jobs.job(fn);

  const worker = await createFaktoryWorker({
    queueName: 'test',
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
    queueName: 'test',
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
