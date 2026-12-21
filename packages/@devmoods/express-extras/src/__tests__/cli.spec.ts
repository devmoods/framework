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

test('CLI.wrap({ resources }) shuts them down, also when the action fails', async () => {
  const cli = new CLI();
  const exitCode = process.exitCode;
  const events: string[] = [];
  const resource = {
    name: 'redis',
    start: () => void events.push('start'),
    stop: () => void events.push('stop'),
  };

  try {
    await cli.wrap((arg: string) => void events.push(`action ${arg}`), {
      resources: [resource],
    })('x');

    expect(process.exitCode).toBe(exitCode);

    await cli.wrap(
      () => {
        throw new Error('test');
      },
      { resources: [resource] },
    )();

    expect(process.exitCode).toBe(1);

    expect(events).toEqual(['start', 'action x', 'stop', 'start', 'stop']);
  } finally {
    process.exitCode = exitCode;
  }
});
