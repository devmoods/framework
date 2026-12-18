import { createClient } from '@hey-api/openapi-ts';
import { Command } from 'commander';

import { type FailedJob, type JobBackend } from '../jobs.js';
import {
  registerDefaultCommands,
  registerJobCommands,
  registerManagementCommand,
  runManagementCommands,
} from '../manage.js';
import { postgresJobsMigrationSql } from '../postgres-jobs.js';
import { type AppResource } from '../resources.js';
import { createRouter } from '../router.js';

vi.mock('@devmoods/postgres', async () => {
  const actual = await vi.importActual('@devmoods/postgres');
  return {
    ...actual,
    generateDatabaseTypes: vi.fn(async () => {
      // Mock the file generation - returns successfully without writing files
      return;
    }),
  };
});

vi.mock('@hey-api/openapi-ts', () => {
  return {
    createClient: vi.fn(async () => {
      // Mock the API client generation - returns successfully without writing files
      return;
    }),
  };
});

vi.mock('node:readline', () => {
  return {
    createInterface: vi.fn(() => ({
      question: vi.fn((question, callback) => {
        // Simulate user typing 'testpassword123'
        callback('testpassword123');
      }),
      close: vi.fn(),
    })),
  };
});

test('registerDefaultCommands', () => {
  const program = new Command();
  registerDefaultCommands(null, program);

  expect(program.commands.map((c) => c.name())).toEqual([
    'migrate',
    'routes',
    'password-hash',
    'show-config',
    'generate-api',
    'jobs-migration',
    'generate-db',
  ]);
});

test('registerManagementCommand', () => {
  const program = new Command();

  registerManagementCommand((command) => {
    command('hello').action(() => {});
  }, program);

  expect(program.commands.length).toEqual(1);
});

test.each([true, false])('runManagementCommands: routes', async (withApp) => {
  const app = createRouter();
  const router = createRouter();
  router.get('/hello', {}, async () => {
    return 200;
  });
  app.use('/', router);

  const program = new Command();
  program.exitOverride();
  registerDefaultCommands(withApp ? app : null, program);

  process.argv = ['node', 'manage', 'routes'];
  await runManagementCommands(program);

  process.argv = ['node', 'manage', 'routes', '--openapi'];
  await runManagementCommands(program);

  process.argv = ['node', 'manage', 'routes', '--json'];
  await runManagementCommands(program);
});

test('runManagementCommands: show-config', async () => {
  const program = new Command();
  program.exitOverride();
  registerDefaultCommands(null, program);

  process.argv = ['node', 'manage', 'show-config'];
  await runManagementCommands(program);

  process.argv = ['node', 'manage', 'show-config', '--json'];
  await runManagementCommands(program);
});

test('runManagementCommands: generate-db', async () => {
  const program = new Command();
  program.exitOverride();
  registerDefaultCommands(null, program);

  process.argv = ['node', 'manage', 'generate-db'];
  await runManagementCommands(program);
});

test('runManagementCommands: generate-api', async () => {
  const program = new Command();
  program.exitOverride();
  registerDefaultCommands(null, program);

  process.argv = ['node', 'manage', 'generate-api'];
  await runManagementCommands(program);
  process.argv = ['node', 'manage', 'generate-api', '--no-sdk'];
  await runManagementCommands(program);

  const plugins = vi
    .mocked(createClient)
    .mock.calls.map(([options]) =>
      (options as { plugins: { name: string }[] }).plugins.map(
        ({ name }) => name,
      ),
    );
  expect(plugins).toEqual([
    ['@hey-api/typescript', '@hey-api/sdk'],
    ['@hey-api/typescript'],
  ]);
});

test('runManagementCommands: password-hash', async () => {
  const program = new Command();
  program.exitOverride();
  registerDefaultCommands(null, program);

  process.argv = ['node', 'manage', 'password-hash'];
  await runManagementCommands(program);
});

test('runManagementCommands: jobs-migration', async () => {
  const program = new Command();
  program.exitOverride();
  registerDefaultCommands(null, program);
  const write = vi
    .spyOn(process.stdout, 'write')
    .mockImplementation(() => true);

  process.argv = ['node', 'manage', 'jobs-migration'];
  await runManagementCommands(program);
  process.argv = ['node', 'manage', 'jobs-migration', '--table', 'my_jobs'];
  await runManagementCommands(program);

  expect(write.mock.calls.map(([text]) => text)).toEqual([
    postgresJobsMigrationSql(),
    postgresJobsMigrationSql({ table: 'my_jobs' }),
  ]);
});

describe('job commands', () => {
  const failedJob: FailedJob = {
    id: 'job-1',
    jobName: 'sendEmail',
    queue: 'default',
    args: { to: 'a@example.com' },
    attempts: 1,
    failedAt: new Date('2026-12-01T10:00:00.000Z'),
    // Text from the job: control characters must not reach the terminal.
    lastError: 'Error: SMTP\u001b[31m down\r\n    at send (mail.js:1:1)',
  };

  class TestBackend implements JobBackend {
    async enqueue() {}
    createWorker() {
      return { start: async () => {}, stop: async () => {} };
    }
    listFailedJobs = vi.fn(async (): Promise<FailedJob[]> => [
      failedJob,
      { ...failedJob, id: 'job-2', attempts: 26, lastError: null },
    ]);
    retryFailedJob = vi.fn(async (id: string) => id === 'job-1');
    retryFailedJobs = vi.fn(async () => 3);
    deleteFailedJobs = vi.fn(async () => 2);
  }

  class OldBackend implements JobBackend {
    async enqueue() {}
    createWorker() {
      return { start: async () => {}, stop: async () => {} };
    }
  }

  const run = async (
    backend: JobBackend | [JobBackend, AppResource[]],
    ...args: string[]
  ) => {
    const program = new Command();
    program.exitOverride();
    const [jobBackend, resources] = Array.isArray(backend)
      ? backend
      : [backend, undefined];
    registerJobCommands(jobBackend, { program, resources });
    const stdout = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation(() => true);
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    process.exitCode = undefined;
    try {
      process.argv = ['node', 'manage', 'jobs', ...args];
      await runManagementCommands(program);
      return {
        output: stdout.mock.calls.map(([text]) => String(text)).join(''),
        errors: stderr.mock.calls.map(([text]) => String(text)).join(''),
        exitCode: process.exitCode,
      };
    } finally {
      stdout.mockRestore();
      stderr.mockRestore();
      process.exitCode = undefined;
    }
  };

  test('jobs failed lists failed jobs on one line each', async () => {
    const backend = new TestBackend();
    const { output, exitCode } = await run(
      backend,
      'failed',
      '--queue',
      'default',
      '--limit',
      '5',
    );
    expect(exitCode).toBeUndefined();
    expect(backend.listFailedJobs).toHaveBeenCalledWith({
      queue: 'default',
      limit: 5,
    });
    expect(output).toBe(
      '2026-12-01T10:00:00.000Z  job-1  default  sendEmail  1 attempt  Error: SMTP [31m down\n' +
        '2026-12-01T10:00:00.000Z  job-2  default  sendEmail  26 attempts  (no error saved)\n',
    );

    await run(backend, 'failed');
    expect(backend.listFailedJobs).toHaveBeenLastCalledWith({
      queue: undefined,
      limit: 100,
    });
  });

  test.each([
    ['failed'],
    ['retry', 'job-1'],
    ['retry', '--all'],
    ['delete-failed'],
  ])('jobs %j starts the resources and stops them after', async (...args) => {
    const backend = new TestBackend();
    const steps: string[] = [];
    const resource: AppResource = {
      name: 'redis',
      start: () => {
        steps.push('start');
      },
      stop: () => {
        steps.push('stop');
      },
    };
    const calls = [
      backend.listFailedJobs,
      backend.retryFailedJob,
      backend.retryFailedJobs,
      backend.deleteFailedJobs,
    ];
    for (const call of calls) {
      call.mockImplementationOnce((async () => {
        steps.push('command');
        return [];
      }) as never);
    }
    await run([backend, [resource]], ...args);
    expect(steps).toEqual(['start', 'command', 'stop']);
  });

  test('jobs failed cuts a long error', async () => {
    const backend = new TestBackend();
    backend.listFailedJobs.mockResolvedValueOnce([
      { ...failedJob, lastError: 'x'.repeat(300) },
    ]);
    const { output } = await run(backend, 'failed');
    expect(output).toContain(`  ${'x'.repeat(199)}…\n`);
  });

  test('jobs failed --json prints the whole jobs', async () => {
    const backend = new TestBackend();
    const { output } = await run(backend, 'failed', '--json');
    expect(JSON.parse(output)).toEqual([
      { ...failedJob, failedAt: failedJob.failedAt.toISOString() },
      {
        ...failedJob,
        id: 'job-2',
        attempts: 26,
        lastError: null,
        failedAt: failedJob.failedAt.toISOString(),
      },
    ]);
  });

  test('jobs failed says when there are none', async () => {
    const backend = new TestBackend();
    backend.listFailedJobs.mockResolvedValueOnce([]);
    expect((await run(backend, 'failed')).output).toBe('No failed jobs\n');
  });

  test('jobs failed fails on a bad limit', async () => {
    const backend = new TestBackend();
    backend.listFailedJobs.mockRejectedValueOnce(
      new RangeError('limit must be a positive integer'),
    );
    const { errors, exitCode } = await run(backend, 'failed', '--limit', 'x');
    expect(backend.listFailedJobs).toHaveBeenCalledWith({
      queue: undefined,
      limit: Number.NaN,
    });
    expect(errors).toContain('limit must be a positive integer');
    expect(exitCode).toBe(1);
  });

  test('jobs retry <id> retries one job', async () => {
    const backend = new TestBackend();
    expect(await run(backend, 'retry', 'job-1')).toEqual({
      output: 'Retried job job-1\n',
      errors: expect.stringContaining('Command succeeded'),
      exitCode: undefined,
    });
    expect(backend.retryFailedJob).toHaveBeenCalledWith('job-1');

    const missing = await run(backend, 'retry', 'job-9');
    expect(missing.errors).toContain('No failed job has the id job-9');
    expect(missing.exitCode).toBe(1);
  });

  test('jobs retry --all retries many jobs', async () => {
    const backend = new TestBackend();
    const { output } = await run(
      backend,
      'retry',
      '--all',
      '--queue',
      'default',
      '--job-name',
      'sendEmail',
    );
    expect(output).toBe('Retried 3 failed jobs\n');
    expect(backend.retryFailedJobs).toHaveBeenCalledWith({
      queue: 'default',
      jobName: 'sendEmail',
    });
  });

  test.each([
    [['retry'], 'Give a job id, or --all to retry all failed jobs'],
    [['retry', 'job-1', '--all'], 'Give a job id or --all, not both'],
    [
      ['retry', 'job-1', '--queue', 'default'],
      '--queue and --job-name work only with --all',
    ],
    [
      ['retry', 'job-1', '--job-name', 'sendEmail'],
      '--queue and --job-name work only with --all',
    ],
    [
      ['delete-failed', '--before', 'yesterday'],
      '--before must be a time, like 2026-12-01 or 2026-12-01T12:00:00Z',
    ],
  ])('jobs %j fails: %s', async (args, message) => {
    const backend = new TestBackend();
    const { errors, exitCode } = await run(backend, ...args);
    expect(errors).toContain(message);
    expect(exitCode).toBe(1);
    expect(backend.retryFailedJob).not.toHaveBeenCalled();
    expect(backend.retryFailedJobs).not.toHaveBeenCalled();
    expect(backend.deleteFailedJobs).not.toHaveBeenCalled();
  });

  test('jobs delete-failed deletes failed jobs', async () => {
    const backend = new TestBackend();
    const { output } = await run(
      backend,
      'delete-failed',
      '--before',
      '2026-12-01',
    );
    expect(output).toBe('Deleted 2 failed jobs\n');
    expect(backend.deleteFailedJobs).toHaveBeenCalledWith({
      before: new Date('2026-12-01T00:00:00.000Z'),
    });

    const before = Date.now();
    await run(backend, 'delete-failed');
    const [{ before: now }] = backend.deleteFailedJobs.mock.lastCall as [
      { before: Date },
    ];
    expect(now.getTime()).toBeGreaterThanOrEqual(before);
  });

  test.each([
    [['failed'], 'OldBackend can not list failed jobs'],
    [['retry', 'job-1'], 'OldBackend can not retry failed jobs'],
    [['retry', '--all'], 'OldBackend can not retry failed jobs'],
    [['delete-failed'], 'OldBackend can not delete failed jobs'],
  ])('jobs %j fails on a backend without it', async (args, message) => {
    const { errors, exitCode } = await run(new OldBackend(), ...args);
    expect(errors).toContain(message);
    expect(exitCode).toBe(1);
  });
});
