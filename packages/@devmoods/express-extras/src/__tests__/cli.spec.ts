import { type WriteStream } from 'node:tty';

import { CLI } from '../cli.js';

test('CLI', () => {
  const cli = new CLI();

  const write = vi.fn();
  const output = {
    write,
  } as unknown as WriteStream;

  cli.writeLine('hello', output);
  cli.redLine('error', output);
  cli.greenLine('success', output);

  expect(write).toHaveBeenCalledTimes(3);
});

test('CLI.wrap', async () => {
  const cli = new CLI({ printStackTraces: true });
  const exitCode = process.exitCode;

  try {
    await cli.wrap(() => {})();

    await cli.wrap(() => {
      throw new Error('test');
    })();

    await cli.wrap(() => {
      throw 'string error';
    })();

    expect(process.exitCode).toBe(1);
  } finally {
    process.exitCode = exitCode;
  }
});
