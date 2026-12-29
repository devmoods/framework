import { resolve } from 'node:path';
import { unescape } from 'node:querystring';

import { config } from '@devmoods/config';
import { generateDatabaseTypes, asCli } from '@devmoods/postgres';
import { Command } from 'commander';

import { hashPassword } from './auth.js';
import { CLI } from './cli.js';
import { importOptional } from './importOptional.js';
import { type FailedJob, type JobBackend } from './jobs.js';
import { postgresJobsMigrationSql } from './postgres-jobs.js';
import { type AppResource } from './resources.js';
import { parseRoutes, toOpenAPISpec, type RouteSource } from './routes.js';

const defaultProgram = new Command();

export function registerManagementCommand(
  register: (command: Command['command'], cli: CLI) => void,
  program: Command = defaultProgram,
) {
  const cli = new CLI({ printStackTraces: process.argv.includes('--verbose') });
  register(program.command.bind(program), cli);
}

export async function runManagementCommands(program: Command = defaultProgram) {
  if (!program.options.some((o) => o.name() === 'verbose')) {
    program.option('--verbose', 'Verbose mode');
  }
  await program.parseAsync(process.argv);
}

export function registerDefaultCommands(
  app: RouteSource | null,
  program: Command = defaultProgram,
) {
  registerManagementCommand((command, cli) => {
    const migrate = command('migrate');
    asCli(migrate, cli);
  }, program);

  registerManagementCommand((command, cli) => {
    command('routes')
      .option('--openapi', 'Output OpenAPI schema')
      .option(
        '--path-prefix <prefix>',
        "Only routes under this path in the OpenAPI schema, '/' for all",
        '/api/',
      )
      .option('--json', 'Output JSON')
      .action(
        cli.wrap(
          async (options: {
            openapi: boolean;
            pathPrefix: string;
            json: boolean;
          }) => {
            if (!app) {
              return;
            }

            if (options.openapi) {
              const routes = toOpenAPISpec(app, undefined, {
                pathPrefix: options.pathPrefix,
              });
              // oxlint-disable-next-line no-console
              console.log(JSON.stringify(routes, null, 2));
              return;
            }

            const routes = parseRoutes(app);
            if (options.json) {
              // oxlint-disable-next-line no-console
              console.log(JSON.stringify(routes, null, 2));
              return;
            }

            for (const route of routes) {
              cli.writeLine(`${route.method.padEnd(7)} ${route.path}\n`);
            }
          },
        ),
      );
  }, program);

  registerManagementCommand((command, cli) => {
    command('password-hash').action(
      cli.wrap(async () => {
        const password = await cli.readInput('Type a password: ');
        const hash = await hashPassword(password);
        cli.writeLine(`${hash}\n`);
      }),
    );
  }, program);

  registerManagementCommand((command, cli) => {
    command('show-config')
      .description('Print the config, with secret values redacted')
      .option('--json', 'Output JSON')
      .option('--reveal', 'Show secret values too')
      .action(
        cli.wrap(async (options: { json?: boolean; reveal?: boolean }) => {
          const shown = options.reveal ? { ...config } : redactConfig(config);
          if (options.json) {
            // oxlint-disable-next-line no-console
            console.log(JSON.stringify(shown, null, 2));
            return;
          }

          for (const [key, value] of Object.entries(shown)) {
            cli.writeLine(`${key}=${value}\n`);
          }
        }),
      );
  }, program);

  registerManagementCommand((command, cli) => {
    command('generate-api')
      .option('--output <string>', 'Output directory', 'src/types/api-gen')
      .option('--no-sdk', 'Only the types, without a client to call the API')
      .action(
        cli.wrap(async (options: { output: string; sdk: boolean }) => {
          // Loaded here so that a running server does not need it installed
          const { createClient } = await importOptional(
            '@hey-api/openapi-ts',
            () => import('@hey-api/openapi-ts'),
            'The generate-api command',
          );
          const openApiFile = resolve('./openapi.json');
          await createClient({
            input: {
              path: openApiFile,
            },
            output: {
              path: options.output,
              postProcess: [],
              tsConfigPath: resolve('./tsconfig.json'),
              importFileExtension: '.js',
            },
            plugins: [
              {
                enums: 'javascript',
                name: '@hey-api/typescript',
              },
              ...(options.sdk
                ? [
                    {
                      name: '@hey-api/sdk' as const,
                      operations: {
                        strategy: 'byTags' as const,
                        nesting: 'operationId' as const,
                        containerName: '{{name}}Service',
                      },
                      responseStyle: 'data' as const,
                    },
                  ]
                : []),
            ],
          });
        }),
      );
  }, program);

  registerManagementCommand((command, cli) => {
    command('jobs-migration')
      .description('Print a migration for the table of PostgresJobBackend')
      .option('--table <string>', 'Table name', 'express_extras_jobs')
      .action(
        cli.wrap(async (options: { table: string }) => {
          cli.writeLine(postgresJobsMigrationSql({ table: options.table }));
        }),
      );
  }, program);

  registerManagementCommand((command, cli) => {
    command('generate-db')
      .option('--output <string>', 'Output file path', 'src/types/db.gen.ts')
      .option('--connection <string>', 'Database connection string')
      .action(
        cli.wrap(async (options: { output: string; connection?: string }) => {
          await generateDatabaseTypes({
            outputPath: options.output,
            connectionString: options.connection || config.POSTGRES_URL,
          });

          cli.writeLine(
            `Database types generated successfully at: ${options.output}\n`,
          );
        }),
      );
  }, program);
}

// Control characters in text from jobs, so an error can not move the cursor
// or start a new line in the list.
// oxlint-disable-next-line no-control-regex
const controlCharacters = /[\u0000-\u001f\u007f-\u009f]+/g;

const oneLine = (text: string, maxLength = Infinity) => {
  const line = text.replaceAll(controlCharacters, ' ').trim();
  return line.length > maxLength ? `${line.slice(0, maxLength - 1)}…` : line;
};

const formatFailedJob = (job: FailedJob) =>
  [
    job.failedAt.toISOString(),
    job.id,
    job.queue,
    job.jobName,
    `${job.attempts} ${job.attempts === 1 ? 'attempt' : 'attempts'}`,
    job.lastError === null
      ? '(no error saved)'
      : oneLine(job.lastError.split('\n')[0], 200),
  ]
    .map((field) => oneLine(field))
    .join('  ');

function backendMethod<Name extends keyof JobBackend>(
  backend: JobBackend,
  name: Name,
  action: string,
): NonNullable<JobBackend[Name]> {
  const method = backend[name];
  if (typeof method !== 'function') {
    throw new Error(`${backend.constructor.name} can not ${action}`);
  }
  return method.bind(backend) as NonNullable<JobBackend[Name]>;
}

/**
 * `manage jobs failed`, `manage jobs retry` and `manage jobs delete-failed`
 * for the failed jobs of `backend`. `PostgresJobBackend` and `RedisJobBackend`
 * support them. Faktory has its own web UI. `resources` are started before
 * each command and shut down after it, for example `resources.redis(redis)`
 * for the client of a `RedisJobBackend`. See `withResources()`.
 */
export function registerJobCommands(
  backend: JobBackend,
  {
    resources = [],
    program = defaultProgram,
  }: { resources?: AppResource[]; program?: Command } = {},
) {
  const wrapOptions = { resources };
  registerManagementCommand((command, cli) => {
    const jobs = command('jobs').description('Failed jobs');

    jobs
      .command('failed')
      .description('List jobs that used up their retries, the last first')
      .option('--queue <name>', 'Only jobs in this queue')
      .option('--limit <number>', 'At most this many jobs', Number, 100)
      .option('--json', 'Output JSON, with the whole error')
      .action(
        cli.wrap(
          async (options: {
            queue?: string;
            limit: number;
            json?: boolean;
          }) => {
            const listFailedJobs = backendMethod(
              backend,
              'listFailedJobs',
              'list failed jobs',
            );
            const failed = await listFailedJobs({
              queue: options.queue,
              limit: options.limit,
            });
            if (options.json) {
              cli.writeLine(`${JSON.stringify(failed, null, 2)}\n`);
              return;
            }
            if (failed.length === 0) {
              cli.writeLine('No failed jobs\n');
              return;
            }
            for (const job of failed) {
              cli.writeLine(`${formatFailedJob(job)}\n`);
            }
          },
          wrapOptions,
        ),
      );

    jobs
      .command('retry [id]')
      .description('Run a failed job again now, with all its retries')
      .option('--all', 'Retry all failed jobs')
      .option('--queue <name>', 'With --all: only jobs in this queue')
      .option('--job-name <name>', 'With --all: only jobs with this name')
      .action(
        cli.wrap(
          async (
            id: string | undefined,
            options: { all?: boolean; queue?: string; jobName?: string },
          ) => {
            if (id !== undefined && options.all) {
              throw new Error('Give a job id or --all, not both');
            }
            if (id === undefined && !options.all) {
              throw new Error(
                'Give a job id, or --all to retry all failed jobs',
              );
            }
            if (
              id !== undefined &&
              (options.queue !== undefined || options.jobName !== undefined)
            ) {
              throw new Error('--queue and --job-name work only with --all');
            }
            if (id !== undefined) {
              const retryFailedJob = backendMethod(
                backend,
                'retryFailedJob',
                'retry failed jobs',
              );
              if (!(await retryFailedJob(id))) {
                throw new Error(
                  `No failed job has the id ${oneLine(id)}, or another job holds its key`,
                );
              }
              cli.writeLine(`Retried job ${oneLine(id)}\n`);
              return;
            }
            const retryFailedJobs = backendMethod(
              backend,
              'retryFailedJobs',
              'retry failed jobs',
            );
            const retried = await retryFailedJobs({
              queue: options.queue,
              jobName: options.jobName,
            });
            cli.writeLine(`Retried ${retried} failed jobs\n`);
          },
          wrapOptions,
        ),
      );

    jobs
      .command('delete-failed')
      .description('Delete failed jobs')
      .option(
        '--before <date>',
        'Only jobs that failed before this time, like 2026-12-01 or 2026-12-01T12:00:00Z (default: now)',
      )
      .action(
        cli.wrap(async (options: { before?: string }) => {
          const before =
            options.before === undefined
              ? new Date()
              : new Date(options.before);
          if (Number.isNaN(before.getTime())) {
            throw new Error(
              '--before must be a time, like 2026-12-01 or 2026-12-01T12:00:00Z',
            );
          }
          const deleteFailedJobs = backendMethod(
            backend,
            'deleteFailedJobs',
            'delete failed jobs',
          );
          const deleted = await deleteFailedJobs({ before });
          cli.writeLine(`Deleted ${deleted} failed jobs\n`);
        }, wrapOptions),
      );
  }, program);
}

const REDACTED = '[redacted]';

/**
 * Config keys and query params whose values `show-config` hides. `AUTH` only
 * counts as the last word, as in `BASIC_AUTH`: `AUTH_COOKIE_SAME_SITE` is not
 * a secret.
 */
const SECRET_NAME =
  /SECRET|PASS|TOKEN|KEY|PRIVATE|CREDENTIAL|WEBHOOK|SIGNATURE|(?:^|[_-])AUTH$/i;

/** The same for camelCase, like `basicAuth`, but not `oAuth`. */
const SECRET_CAMEL_CASE_NAME = /[a-z0-9](?<!^o)Auth$/;

function isSecretName(name: string): boolean {
  return SECRET_NAME.test(name) || SECRET_CAMEL_CASE_NAME.test(name);
}

/**
 * The config with secret values replaced by `[redacted]`: strings and objects
 * under a secret name, and the user info and secret query params in URLs.
 * Numbers and booleans are not secrets, and an empty string shows that it is
 * not set.
 */
function redactConfig(values: object): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(values).map(([key, value]) => [
      key,
      redact(value, isSecretName(key)),
    ]),
  );
}

function redact(value: unknown, secret: boolean): unknown {
  if (typeof value === 'string') {
    if (value === '') {
      return value;
    }
    return secret ? REDACTED : redactUrl(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => redact(item, secret));
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (value instanceof URL) {
    return secret ? REDACTED : redactUrl(value.href);
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    return secret ? REDACTED : value;
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      redact(item, secret || isSecretName(key)),
    ]),
  );
}

/**
 * Hides the user info (the password, or the user name when there is no
 * password: it may be a token) and the secret query params of a URL. The
 * rest is kept as it is, not normalized.
 */
function redactUrl(value: string): string {
  const scheme = /^[a-z][a-z0-9+.-]*:\/\//i.exec(value)?.[0];
  if (!scheme) {
    return value;
  }
  const rest = value.slice(scheme.length);

  // Like URL parsers: the authority ends at the first /, ? or #, and the user
  // info at the last @ in it. A value that is not a valid URL may have a
  // password with one of those in it, so there the user info ends at the
  // last @.
  const authorityEnd = rest.search(/[/?#]/);
  const authority = authorityEnd === -1 ? rest : rest.slice(0, authorityEnd);
  let at = authority.lastIndexOf('@');
  if (at === -1 && !URL.canParse(value)) {
    at = rest.lastIndexOf('@');
  }
  let user = '';
  if (at !== -1) {
    const colon = rest.slice(0, at).indexOf(':');
    user = `${colon === -1 ? '' : rest.slice(0, colon + 1)}${REDACTED}`;
  }

  const afterUser = at === -1 ? rest : rest.slice(at);
  const queryStart = afterUser.search(/[?#]/);
  if (queryStart === -1) {
    return `${scheme}${user}${afterUser}`;
  }
  const params = afterUser
    .slice(queryStart)
    .replace(
      /([?&#])([^=&#]*)=([^&#]*)/g,
      (param, separator: string, name: string) =>
        isSecretParam(unescape(name))
          ? `${separator}${name}=${REDACTED}`
          : param,
    );
  return `${scheme}${user}${afterUser.slice(0, queryStart)}${params}`;
}

/** `sig` is the signature in Azure SAS URLs. */
function isSecretParam(name: string): boolean {
  return isSecretName(name) || name.toLowerCase() === 'sig';
}
