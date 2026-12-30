import { randomUUID } from 'node:crypto';

import { metrics } from '@devmoods/observability';

import { createJobs, PermanentJobError } from '../index.js';
import { createLoggerFactory } from '../logger.js';
import { type PostgresJobBackend } from '../postgres-jobs.js';
import { type RedisJobBackend } from '../redis-jobs.js';

export async function checkPermanentJobError(
  backend: PostgresJobBackend | RedisJobBackend,
) {
  const queue = randomUUID();
  const jobs = createJobs({ queues: [queue], backend });
  const cause = new Error('Recipient rejected');
  const permanent = new PermanentJobError('No such mailbox', { cause });
  let attempts = 0;
  const send = jobs.job({ retry: 1 }, async function send() {
    attempts++;
    if (attempts === 1) {
      throw permanent;
    }
    if (attempts === 2) {
      // An ordinary error with the same name still gets its retry.
      throw Object.assign(new Error('Try later'), {
        name: 'PermanentJobError',
      });
    }
  });
  const id = await send.delay(undefined, { key: queue });
  const worker = backend.createWorker({ queues: [queue], jobs: [send] });
  const distribution = vi.spyOn(metrics, 'distribution');
  const captureError = vi.fn();
  const logs = createLoggerFactory({
    outputs: [{ captureError, write: () => true }],
  });

  try {
    await logs.run(() => worker.start());
    await vi.waitFor(async () => {
      expect(await backend.listFailedJobs({ queue })).toMatchObject([
        {
          id,
          attempts: 1,
          lastError: expect.stringContaining(
            'PermanentJobError: No such mailbox',
          ),
        },
      ]);
    });

    expect(captureError).toHaveBeenCalledExactlyOnceWith(
      permanent,
      expect.objectContaining({ jobName: 'send', jobId: id }),
    );
    expect(permanent.cause).toBe(cause);

    expect(await backend.retryFailedJob(id)).toBe(true);
    await vi.waitFor(() => expect(attempts).toBe(3), { timeout: 3000 });
  } finally {
    await worker.stop();
  }

  const outcomes = distribution.mock.calls
    .filter(([metric]) => metric === 'job_duration_seconds')
    .map(([, , attributes]) => attributes?.outcome);

  expect(outcomes).toEqual(['failed', 'retried', 'succeeded']);
  expect(await backend.listFailedJobs({ queue })).toEqual([]);
}
