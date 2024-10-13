import { program } from 'commander';
import { type Express } from 'express';
import { parseExpressApp } from 'express-route-parser';

import { hashPassword } from './auth.js';
import { CLI } from './cli.js';
import { asCli } from './migrate.js';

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
    command('routes').action(
      cli.wrap(async () => {
        if (!app) return;
        const routes = parseExpressApp(app);
        for (const route of routes) {
          cli.writeLine(
            `${route.method.toLocaleUpperCase().padEnd(5)} ${route.path}\n`,
          );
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
