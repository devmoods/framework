import { resolve } from 'node:path';

import { config } from '@devmoods/config';
import { generateDatabaseTypes, asCli } from '@devmoods/postgres';
import { createClient } from '@hey-api/openapi-ts';
import { Command } from 'commander';
import { type Application } from 'express';

import { hashPassword } from './auth.js';
import { CLI } from './cli.js';
import { parseRoutes, toOpenAPISpec } from './routes.js';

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
  app: Application | null,
  program: Command = defaultProgram,
) {
  registerManagementCommand((command, cli) => {
    const migrate = command('migrate');
    asCli(migrate, cli);
  }, program);

  registerManagementCommand((command, cli) => {
    command('routes')
      .option('--openapi', 'Output OpenAPI schema')
      .option('--json', 'Output JSON')
      .action(
        cli.wrap(async (options: { openapi: boolean; json: boolean }) => {
          if (!app) {
            return;
          }

          if (options.openapi) {
            const routes = toOpenAPISpec(app);
            // eslint-disable-next-line no-console
            console.log(JSON.stringify(routes, null, 2));
            return;
          }

          const routes = parseRoutes(app);
          if (options.json) {
            // eslint-disable-next-line no-console
            console.log(JSON.stringify(routes, null, 2));
            return;
          }

          for (const route of routes) {
            cli.writeLine(`${route.method.padEnd(7)} ${route.path}\n`);
          }
        }),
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
      .option('--json', 'Output JSON')
      .action(
        cli.wrap(async (options: { json: boolean }) => {
          if (options.json) {
            // eslint-disable-next-line no-console
            console.log(JSON.stringify(config, null, 2));
            return;
          }

          for (const [key, value] of Object.entries(config)) {
            cli.writeLine(`${key}=${value}\n`);
          }
        }),
      );
  }, program);

  registerManagementCommand((command, cli) => {
    command('generate-api')
      .option('--output <string>', 'Output directory', 'src/types/api-gen')
      .action(
        cli.wrap(async (options: { output: string }) => {
          const openApiFile = resolve('./openapi.json');
          await createClient({
            input: {
              path: openApiFile,
            },
            output: {
              format: null,
              path: options.output,
              lint: null,
              tsConfigPath: resolve('./tsconfig.json'),
              importFileExtension: '.js',
            },
            plugins: [
              {
                enums: 'javascript',
                name: '@hey-api/typescript',
              },
              {
                asClass: true,
                classStructure: 'off',
                /* v8 ignore start -- @preserve */
                classNameBuilder: (name) => `${name}Service`,
                /* v8 ignore end -- @preserve */
                name: '@hey-api/sdk',
              },
            ],
          });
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
