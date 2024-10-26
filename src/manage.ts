import { program } from 'commander';
import { type Express } from 'express';

import { hashPassword } from './auth.js';
import { CLI } from './cli.js';
import { asCli } from './migrate.js';
import { parseRoutes } from './routes.js';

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
      .action(
        cli.wrap(async (options: { openapi: boolean }) => {
          if (!app) return;
          if (options.openapi) {
            console.error('Not implemented yet');
          } else {
            const routes = parseRoutes(app);
            for (const route of routes) {
              cli.writeLine(`${route.method.padEnd(7)} ${route.path}\n`);
            }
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
}
