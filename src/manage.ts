import { program } from 'commander';

type Command = typeof program.command;

export function registerManagementCommand(
  register: (command: Command) => void,
) {
  register(program.command.bind(program));
}

export async function runManagementCommands() {
  await program.parseAsync(process.argv);
}
