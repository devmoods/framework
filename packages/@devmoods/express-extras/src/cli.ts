import { stdin, stdout, stderr } from 'node:process';
import * as readline from 'node:readline';
import { type WriteStream } from 'node:tty';

import { startTimer } from '@devmoods/observability';
import chalk from 'chalk';

import { type AppResource, withResources } from './resources.js';

export interface CLIOptions {
  printStackTraces?: boolean;
}

export class CLI {
  options: CLIOptions;

  constructor(options: CLIOptions = {}) {
    this.options = options;
  }

  writeLine(message: string, output: WriteStream = stdout) {
    output.write(`${message}`);
  }

  greenLine(message: string, output: WriteStream = stdout) {
    output.write(`${chalk.green(message)}\n`);
  }

  redLine(message: string, output: WriteStream = stderr) {
    output.write(`${chalk.red(message)}\n`);
  }

  /* c8 ignore next 10 */
  readInput(question: string): Promise<string> {
    const rl = readline.createInterface({ input: stdin, output: stderr });
    return new Promise((resolve) => {
      rl.question(question, (answer) => {
        resolve(answer);
        rl.close();
      });
    });
  }

  /**
   * Makes a command action that prints how it went, and sets the exit code
   * to 1 when it fails. `resources` are started before the action, and shut
   * down after it, also when it fails. See `withResources()`.
   */
  wrap(
    action: (...args: any[]) => void | Promise<void>,
    { resources = [] }: { resources?: AppResource[] } = {},
  ) {
    return async (...args: any[]) => {
      const timer = startTimer();
      try {
        await withResources(resources, () => action(...args));
        this.greenLine(
          `Command succeeded in ${timer.getDuration().toFixed(4)}s`,
          stderr,
        );
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        this.redLine(message);
        process.exitCode = 1;
        /* v8 ignore next -- @preserve */
        if (
          this.options.printStackTraces &&
          error instanceof Error &&
          error.stack
        ) {
          this.writeLine('\nStack trace:\n', stderr);
          this.redLine(error.stack);
        }
      }
    };
  }
}
