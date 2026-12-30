import { type LoggerAdapter } from '@devmoods/observability';

import { createJobs, type JobBackend } from '../jobs.js';
import { createLoggerFactory } from '../logger.js';

function captureLogs() {
  const captured: Array<[Error | null, Record<string, any> | undefined]> = [];
  const lines: Record<string, any>[] = [];
  const adapter: LoggerAdapter = {
    captureError(error, attributes) {
      captured.push([error, attributes]);
    },
    write(line) {
      lines.push(line);
      return true;
    },
  };

  return {
    captured,
    lines,
    logs: createLoggerFactory({ level: 'info', outputs: [adapter] }),
  };
}

function createFailingBackend(error: Error): JobBackend {
  return {
    enqueue: vi.fn().mockRejectedValue(error),
    createWorker: vi.fn(),
  };
}

test('delay() does not log job args when enqueue fails', async () => {
  const enqueueError = new Error('backend unavailable');
  const backend = createFailingBackend(enqueueError);
  const jobs = createJobs({ queues: ['default'], backend });
  const sendEmail = jobs.job<{
    to: string;
    subject: string;
    message: string;
  }>(async function sendEmail() {});
  const { captured, lines, logs } = captureLogs();
  const secretToken = 'eyJwYXlsb2FkIjp7InVzZXJJZCI6IjEifX0.secret-token';
  const otp = '482913';

  await expect(
    logs.run(() =>
      sendEmail.delay({
        to: 'person@example.com',
        subject: `${otp} is your login code`,
        message: `https://app.example.com/auth/magic-link/${secretToken}`,
      }),
    ),
  ).rejects.toBe(enqueueError);

  expect(captured).toHaveLength(1);
  expect(captured[0]![0]).toBe(enqueueError);
  expect(captured[0]![1]).toMatchObject({
    jobId: expect.any(String),
    jobName: 'sendEmail',
  });
  expect(captured[0]![1]).not.toHaveProperty('args');

  expect(lines).toHaveLength(1);
  expect(lines[0]).toMatchObject({
    level: 'error',
    name: 'jobs',
    message: 'failed to create job',
    jobId: captured[0]![1]!.jobId,
    jobName: 'sendEmail',
  });
  expect(lines[0]).not.toHaveProperty('args');

  const serialized = JSON.stringify({ captured: captured[0]![1], lines });

  expect(serialized).not.toContain(secretToken);
  expect(serialized).not.toContain(otp);
  expect(serialized).not.toContain('person@example.com');
});

test('delay() logs keyed jobId without args when enqueue fails', async () => {
  const enqueueError = new Error('redis down');
  const backend = createFailingBackend(enqueueError);
  const jobs = createJobs({ queues: ['default'], backend });
  const sendReset = jobs.job<{ resetLink: string }>(
    async function sendReset() {},
  );
  const { captured, lines, logs } = captureLogs();
  const resetLink = 'https://app.example.com/auth/forgot/secret-reset-token';

  await expect(
    logs.run(() => sendReset.delay({ resetLink }, { key: 'user-42' })),
  ).rejects.toBe(enqueueError);

  expect(captured).toHaveLength(1);
  expect(captured[0]![1]).toMatchObject({
    jobId: 'sendReset:user-42',
    jobName: 'sendReset',
  });
  expect(captured[0]![1]).not.toHaveProperty('args');

  expect(lines).toHaveLength(1);
  expect(lines[0]).toMatchObject({
    message: 'failed to create job',
    jobId: 'sendReset:user-42',
    jobName: 'sendReset',
  });
  expect(lines[0]).not.toHaveProperty('args');
  expect(JSON.stringify({ captured: captured[0]![1], lines })).not.toContain(
    resetLink,
  );
});

test('delay() rethrows the enqueue error for circular args without logging them', async () => {
  const enqueueError = new Error('postgres down');
  const backend = createFailingBackend(enqueueError);
  const jobs = createJobs({ queues: ['default'], backend });
  const task = jobs.job<unknown>(async function task() {});
  const { captured, lines, logs } = captureLogs();
  const circular: Record<string, unknown> = { secret: 'top-secret' };
  circular.self = circular;

  await expect(logs.run(() => task.delay(circular))).rejects.toBe(enqueueError);

  expect(captured).toHaveLength(1);
  expect(captured[0]![1]).not.toHaveProperty('args');
  expect(lines).toHaveLength(1);
  expect(lines[0]).not.toHaveProperty('args');
});
