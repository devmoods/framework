import { resolve } from 'node:path';

import { createClient } from '@hey-api/openapi-ts';
import { program } from 'commander';
import { type Express } from 'express';

import { hashPassword } from './auth.js';
import { CLI } from './cli.js';
import { config } from './config.js';
import { asCli } from './migrate.js';
import { parseRoutes, toOpenAPISpec } from './routes.js';

type Command = typeof program.command;

export function registerManagementCommand(
  register: (command: Command, cli: CLI) => void,
) {
  const cli = new CLI({ printStackTraces: process.argv.includes('--verbose') });
  register(program.command.bind(program), cli);
}

export async function runManagementCommands() {
  program.option('--verbose', 'Verbose mode');
  await program.parseAsync(process.argv);
}

export function registerDefaultCommands(app: Express | null) {
  registerManagementCommand((command, cli) => {
    const migrate = command('migrate');
    asCli(migrate, cli);
  });

  registerManagementCommand((command, cli) =>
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
            console.log(JSON.stringify(routes, null, 2));
            return;
          }

          const routes = parseRoutes(app);
          if (options.json) {
            console.log(JSON.stringify(routes, null, 2));
            return;
          }

          for (const route of routes) {
            cli.writeLine(`${route.method.padEnd(7)} ${route.path}\n`);
          }
        }),
      ),
  );

  registerManagementCommand((command, cli) => {
    command('password-hash').action(
      cli.wrap(async () => {
        const password = await cli.readInput('Type a password: ');
        const hash = await hashPassword(password);
        cli.writeLine(`${hash}\n`);
      }),
    );
  });

  registerManagementCommand((command, cli) => {
    command('show-config')
      .option('--json', 'Output JSON')
      .action(
        cli.wrap(async (options: { json: boolean }) => {
          if (options.json) {
            console.log(JSON.stringify(config.value, null, 2));
            return;
          }

          for (const [key, value] of Object.entries(config.value)) {
            cli.writeLine(`${key}=${value}\n`);
          }
        }),
      );
  });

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
              format: 'prettier',
              path: options.output,
              lint: 'eslint',
              tsConfigPath: resolve('./tsconfig.json'),
            },
            plugins: [
              {
                enums: 'javascript',
                name: '@hey-api/typescript',
              },
              {
                asClass: true,
                classStructure: 'off',
                classNameBuilder: (name) => `${name}Service`,
                name: '@hey-api/sdk',
              },
            ],
          });
        }),
      );
  });

  registerManagementCommand((command, cli) => {
    command('generate-db')
      .option('--output <string>', 'Output file path', 'src/types/db.gen.ts')
      .option('--connection <string>', 'Database connection string')
      .action(
        cli.wrap(async (options: { output: string; connection?: string }) => {
          const { generateDatabaseTypes } = await import(
            './postgres-ts-generator.js'
          );

          try {
            await generateDatabaseTypes({
              outputPath: options.output,
              connectionString: options.connection || config.value.POSTGRES_URL,
            });

            cli.writeLine(
              `✅ Database types generated successfully at: ${options.output}\n`,
            );
          } catch (error) {
            cli.writeLine(`❌ Failed to generate database types: ${error}\n`);
          }
        }),
      );
  });
}
