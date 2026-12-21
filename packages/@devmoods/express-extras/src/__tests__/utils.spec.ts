import { readEnv, TimeoutError, withDeadline } from '../utils.js';

test('readEnv', () => {
  expect(readEnv('FOO')).toEqual(undefined);
  expect(readEnv('FOO', 'foo')).toEqual('foo');

  process.env.FOO = 'foo';

  expect(readEnv('FOO')).toEqual('foo');

  process.env.FOO = 'foo';

  expect(readEnv('FOO', 'bar')).toEqual('foo');

  process.env.USE_FOO = 'true';

  expect(readEnv.boolean('USE_FOO', false)).toEqual(true);

  process.env.USE_FOO = 'false';

  expect(readEnv.boolean('USE_FOO', true)).toEqual(false);

  process.env.FOO_LIMIT = '1';

  expect(readEnv.number('FOO_LIMIT', 2)).toEqual(1);

  delete process.env.FOO_LIMIT;

  expect(readEnv.number('FOO_LIMIT', 2)).toEqual(2);

  process.env.FOO_LIMIT = '   ';

  expect(readEnv.number('FOO_LIMIT', 2)).toEqual(2);

  process.env.FOO_LIMIT = 'not-a-number';

  expect(() => readEnv.number('FOO_LIMIT', 2)).toThrow(
    'Expected finite number for env FOO_LIMIT',
  );

  process.env.FOO_LIMIT = 'Infinity';

  expect(() => readEnv.number('FOO_LIMIT', 2)).toThrow(
    'Expected finite number for env FOO_LIMIT',
  );

  delete process.env.FOO_LIMIT;
});

describe('withDeadline', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  test('resolves with the value of the task, and clears the timer', async () => {
    vi.useFakeTimers();

    await expect(withDeadline(async () => 'done', 1000)).resolves.toBe('done');
    expect(vi.getTimerCount()).toBe(0);
  });

  test('rejects with the error of the task, and clears the timer', async () => {
    vi.useFakeTimers();

    await expect(
      withDeadline(() => Promise.reject(new Error('Broken')), 1000),
    ).rejects.toThrow('Broken');
    expect(vi.getTimerCount()).toBe(0);
  });

  test('rejects when the task throws before it returns a promise', async () => {
    vi.useFakeTimers();

    await expect(
      withDeadline(() => {
        throw new Error('Broken');
      }, 1000),
    ).rejects.toThrow('Broken');
    expect(vi.getTimerCount()).toBe(0);
  });

  test('resolves when the task is done just before the deadline', async () => {
    vi.useFakeTimers();
    const result = withDeadline(
      () => new Promise<string>((resolve) => setTimeout(resolve, 999, 'done')),
      1000,
    );
    await vi.advanceTimersByTimeAsync(999);

    await expect(result).resolves.toBe('done');
    expect(vi.getTimerCount()).toBe(0);
  });

  test('rejects with a TimeoutError at the deadline, and the task goes on', async () => {
    vi.useFakeTimers();
    const taskDone = vi.fn();
    const result = withDeadline(
      () =>
        new Promise<void>((resolve) => setTimeout(resolve, 5000)).then(
          taskDone,
        ),
      1000,
    );
    const assertion = expect(result).rejects.toThrow(
      new TimeoutError('Not done in 1000 ms'),
    );
    await vi.advanceTimersByTimeAsync(1000);
    await assertion;

    await expect(result).rejects.toBeInstanceOf(TimeoutError);

    expect(taskDone).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(4000);

    expect(taskDone).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  test.each([-1, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 31])(
    'rejects ms = %s without running the task',
    async (ms) => {
      const task = vi.fn(async () => 'done');

      await expect(withDeadline(task, ms)).rejects.toThrow(RangeError);
      expect(task).not.toHaveBeenCalled();
    },
  );

  test('takes 0 and the largest delay setTimeout takes', async () => {
    await expect(withDeadline(async () => 'a', 0)).resolves.toBe('a');
    await expect(withDeadline(async () => 'b', 2 ** 31 - 1)).resolves.toBe('b');
  });
});
