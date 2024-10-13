import { stdin, stdout, stderr } from 'node:process';
import * as readline from 'node:readline';
import { type WriteStream } from 'node:tty';

import chalk from 'chalk';

export class CLI {
  writeLine(message: string, output: WriteStream = stdout) {
    output.write(`${message}`);
  }

  greenLine(message: string, output: WriteStream = stdout) {
    output.write(`${chalk.green(message)}\n`);
  }

  redLine(message: string, output: WriteStream = stderr) {
    output.write(`${chalk.red(message)}\n`);
  }

  readInput(question: string): Promise<string> {
    const rl = readline.createInterface({ input: stdin, output: stderr });
    return new Promise((resolve) => {
      rl.question(question, (answer) => {
        resolve(answer);
        rl.close();
      });
    });
  }

  wrap(action: (...args: any[]) => void | Promise<void>) {
    return async (...args: any[]) => {
      try {
        await action(...args);
      } catch (error: any) {
        this.redLine(error.message);
      }
    };
  }
}
