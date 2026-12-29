import { define, loadConfig, t } from '@devmoods/config';
import { createClient } from '@hey-api/openapi-ts';
import { Command } from 'commander';

import { config } from '../config.js';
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

test('routes --openapi --path-prefix', async () => {
  const app = createRouter();
  app.get('/hello', {}, async () => 200);
  app.get('/api/hello', {}, async () => 200);

  const program = new Command();
  program.exitOverride();
  registerDefaultCommands(app, program);

  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const paths = async (...args: string[]) => {
    log.mockClear();
    process.argv = ['node', 'manage', 'routes', '--openapi', ...args];
    await runManagementCommands(program);
    return Object.keys(JSON.parse(log.mock.calls[0][0]).paths);
  };

  await expect(paths()).resolves.toEqual(['/api/hello']);
  await expect(paths('--path-prefix', '/')).resolves.toEqual([
    '/hello',
    '/api/hello',
  ]);
});

describe('show-config', () => {
  const defs = define({
    PORT: t.number(),
    DEBUG: t.boolean(),
    EMPTY_SECRET: t.string(),
    PUBLIC_URL: t.string(),
    AUTH_JWT_SECRET: t.string(),
    EMAIL_PASS: t.string(),
    SLACK_TOKEN: t.string(),
    STRIPE_SECRET_KEY: t.string(),
    AUTH_TOKEN_EXPIRES: t.number(),
    AUTH: t.string(),
    BASIC_AUTH: t.string(''),
    HTTP_BASIC_AUTH: t.string(),
    EMPTY_AUTH: t.string(),
    REQUIRE_AUTH: t.boolean(),
    AUTH_COOKIE_SAME_SITE: t.string(),
    GOOGLE_AUTH_CLIENT_ID: t.string(),
    GOOGLE_OAUTH: t.string(),
    AUTH_PARAM_URL: t.string(),
    POSTGRES_URL: t.string(),
    REDIS_URL: t.string(),
    SENTRY_DSN: t.string(),
    SIGNED_URL: t.string(),
    ODD_URL: t.string(),
    PATH_URL: t.string(),
    PORT_URL: t.string(),
    HASH_URL: t.string(),
    SLASH_URL: t.string(),
    URL_OBJECT: {
      parse: () => new URL('postgres://user:url-pass@host/db?token=url-token'),
    },
    PRIVATE_URL: { parse: () => new URL('https://host/private-path') },
    LIST: { parse: () => ['https://token@example.com', 'plain'] },
    NESTED: {
      parse: () => ({ name: 'app', apiKey: 'k1', deep: { value: 'v' } }),
    },
    NESTED_AUTH_NAMES: {
      parse: () => ({
        basicAuth: 'me:camel-pass',
        s3Auth: 'me:digit-pass',
        oAuth: 'on',
        googleOAuth: 'on',
        authSource: 'admin',
      }),
    },
    PRIVATE_KEYS: { parse: () => ({ main: 'k2' }) },
    DATE: { parse: () => new Date('2026-12-01T10:00:00.000Z') },
    SECRET_BUFFER: { parse: () => Buffer.from('k3') },
    MISSING: { parse: () => null },
  });
  const source = {
    PORT: '3000',
    DEBUG: 'true',
    EMPTY_SECRET: '',
    PUBLIC_URL: 'https://example.com',
    AUTH_JWT_SECRET: 'jwt-secret',
    EMAIL_PASS: 'email-pass',
    SLACK_TOKEN: 'slack-token',
    STRIPE_SECRET_KEY: 'sk_test',
    AUTH_TOKEN_EXPIRES: '3600',
    AUTH: 'auth-user:auth-pass',
    BASIC_AUTH: 'me:basic-pass',
    HTTP_BASIC_AUTH: 'me:http-pass',
    EMPTY_AUTH: '',
    REQUIRE_AUTH: 'true',
    AUTH_COOKIE_SAME_SITE: 'lax',
    GOOGLE_AUTH_CLIENT_ID: 'client-id',
    GOOGLE_OAUTH: 'enabled',
    AUTH_PARAM_URL:
      'https://example.com/db?authSource=admin&auth_type=basic&oauth=on&auth=param-1&basic%5Fauth=param-2&X-Auth=param-3&proxyAuth=param-4&oAuth=on',
    POSTGRES_URL:
      'postgres://user:p@ss@localhost:5432/db?sslmode=require&password=pg-pass',
    REDIS_URL: 'redis://:redis-pass@localhost:6379',
    SENTRY_DSN: 'https://public-key@o1.ingest.sentry.io/1',
    SIGNED_URL:
      'https://example.com/file?X-Amz-Date=1&X-Amz-Signature=amz-sig&sig=azure-sig&access%5Ftoken=a#id_token=i',
    ODD_URL: 'https://example.com?flag&page=1',
    PATH_URL: 'https://example.com/users/@alice?page=1',
    PORT_URL: 'https://host:8080/a@b',
    HASH_URL: 'redis://:hash#pass@host?db=1',
    SLASH_URL: 'postgres://user:slash/pass@host/db',
  };
  const secrets = [
    'jwt-secret',
    'email-pass',
    'slack-token',
    'sk_test',
    'auth-pass',
    'basic-pass',
    'http-pass',
    'param-1',
    'param-2',
    'param-3',
    'param-4',
    'camel-pass',
    'digit-pass',
    'p@ss',
    'pg-pass',
    'redis-pass',
    'public-key',
    'access%5Ftoken=a',
    'id_token=i',
    'amz-sig',
    'azure-sig',
    'hash#pass',
    'slash/pass',
    'url-pass',
    'url-token',
    'private-path',
    'k1',
    'k2',
    'k3',
  ];
  const redacted = {
    PORT: 3000,
    DEBUG: true,
    EMPTY_SECRET: '',
    PUBLIC_URL: 'https://example.com',
    AUTH_JWT_SECRET: '[redacted]',
    EMAIL_PASS: '[redacted]',
    SLACK_TOKEN: '[redacted]',
    STRIPE_SECRET_KEY: '[redacted]',
    AUTH_TOKEN_EXPIRES: 3600,
    AUTH: '[redacted]',
    BASIC_AUTH: '[redacted]',
    HTTP_BASIC_AUTH: '[redacted]',
    EMPTY_AUTH: '',
    REQUIRE_AUTH: true,
    AUTH_COOKIE_SAME_SITE: 'lax',
    GOOGLE_AUTH_CLIENT_ID: 'client-id',
    GOOGLE_OAUTH: 'enabled',
    AUTH_PARAM_URL:
      'https://example.com/db?authSource=admin&auth_type=basic&oauth=on&auth=[redacted]&basic%5Fauth=[redacted]&X-Auth=[redacted]&proxyAuth=[redacted]&oAuth=on',
    POSTGRES_URL:
      'postgres://user:[redacted]@localhost:5432/db?sslmode=require&password=[redacted]',
    REDIS_URL: 'redis://:[redacted]@localhost:6379',
    SENTRY_DSN: 'https://[redacted]@o1.ingest.sentry.io/1',
    SIGNED_URL:
      'https://example.com/file?X-Amz-Date=1&X-Amz-Signature=[redacted]&sig=[redacted]&access%5Ftoken=[redacted]#id_token=[redacted]',
    ODD_URL: 'https://example.com?flag&page=1',
    PATH_URL: 'https://example.com/users/@alice?page=1',
    PORT_URL: 'https://host:8080/a@b',
    HASH_URL: 'redis://:[redacted]@host?db=1',
    SLASH_URL: 'postgres://user:[redacted]@host/db',
    URL_OBJECT: 'postgres://user:[redacted]@host/db?token=[redacted]',
    PRIVATE_URL: '[redacted]',
    LIST: ['https://[redacted]@example.com', 'plain'],
    NESTED: { name: 'app', apiKey: '[redacted]', deep: { value: 'v' } },
    NESTED_AUTH_NAMES: {
      basicAuth: '[redacted]',
      s3Auth: '[redacted]',
      oAuth: 'on',
      googleOAuth: 'on',
      authSource: 'admin',
    },
    PRIVATE_KEYS: { main: '[redacted]' },
    DATE: '2026-12-01T10:00:00.000Z',
    SECRET_BUFFER: '[redacted]',
    MISSING: null,
  };

  beforeEach(() => {
    loadConfig(defs, source);
  });

  afterEach(() => {
    loadConfig(config);
  });

  async function showConfig(...args: string[]) {
    const program = new Command();
    program.exitOverride();
    registerDefaultCommands(null, program);
    const write = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation(() => true);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    process.argv = ['node', 'manage', 'show-config', ...args];
    await runManagementCommands(program);

    return [...write.mock.calls, ...log.mock.calls]
      .map(([text]) => text)
      .join('');
  }

  test('redacts secrets', async () => {
    const output = await showConfig();

    const lines = { ...redacted, DATE: new Date(redacted.DATE) };

    expect(output.split('\n')).toEqual([
      ...Object.entries(lines).map(([key, value]) => `${key}=${value}`),
      '',
    ]);

    for (const secret of secrets) {
      expect(output).not.toContain(secret);
    }
  });

  test('redacts secrets in JSON', async () => {
    const output = await showConfig('--json');

    expect(JSON.parse(output)).toEqual(redacted);

    for (const secret of secrets) {
      expect(output).not.toContain(secret);
    }
  });

  test('--reveal shows the secrets', async () => {
    const output = await showConfig('--json', '--reveal');

    expect(JSON.parse(output)).toMatchObject({
      AUTH_JWT_SECRET: 'jwt-secret',
      AUTH: source.AUTH,
      BASIC_AUTH: source.BASIC_AUTH,
      HTTP_BASIC_AUTH: source.HTTP_BASIC_AUTH,
      AUTH_PARAM_URL: source.AUTH_PARAM_URL,
      POSTGRES_URL: source.POSTGRES_URL,
      NESTED: { apiKey: 'k1' },
    });

    const text = await showConfig('--reveal');

    expect(text).toContain('EMAIL_PASS=email-pass\n');
    expect(text).toContain('BASIC_AUTH=me:basic-pass\n');
  });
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
