import { program } from 'commander';
import { type Express } from 'express';
import { parseExpressApp } from 'express-route-parser';

type Command = typeof program.command;

export function registerManagementCommand(
  register: (command: Command) => void,
) {
  register(program.command.bind(program));
}

export async function runManagementCommands() {
  await program.parseAsync(process.argv);
}

export function registerDefaultCommands(app: Express) {
  registerManagementCommand((command) =>
    command('migrate').action(() => {
      console.error('migrate is coming soon');
    }),
  );

  registerManagementCommand((command) =>
    command('routes').action(async () => {
      const routes = parseExpressApp(app);
      for (const route of routes) {
        process.stdout.write(
          `${route.method.toLocaleUpperCase().padEnd(5)} ${route.path}\n`,
        );
      }
    }),
  );
}
