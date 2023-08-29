import { delay } from '@devmoods/fetch';
import { expect, test, vi } from 'vitest';

import { createFaktoryWorker, createJobs, useJobId } from '../faktory.js';

test('faktory', async () => {
  const jobs = createJobs({ queueName: 'test' });
  const send = jobs.job(async function send() {
    return 1;
  });

  expect(await send.execute(undefined)).toEqual(1);
  expect(await send.delay(undefined)).toBeDefined();
  expect(send.executionCount).toEqual(1);
});

test('faktory: execute error', async () => {
  const jobs = createJobs({ queueName: 'test' });
  const send = jobs.job(async function foo() {
    throw new Error();
  });

  expect(send.execute(undefined)).rejects.toThrow();
});

test('faktory: job without name should fail', async () => {
  const jobs = createJobs({ queueName: 'test' });

  expect(() => jobs.job(async () => {})).toThrowError(
    'Can not create job without a name',
  );
});

test('faktory worker', async () => {
  const fn = vi.fn();
  const jobs = createJobs({ queueName: 'test' });

  const ping = jobs.job(async function ping() {
    const jobId = useJobId();
    fn(jobId);
  });

  const worker = await createFaktoryWorker({ queueName: 'test', jobs: [ping] });
  await worker.start();

  const jobId = await ping.delay();

  await delay(100);
  expect(fn).toHaveBeenCalledWith(jobId);

  await worker.stop();
});
