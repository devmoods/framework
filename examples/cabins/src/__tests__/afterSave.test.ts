import { afterSave } from '../api/afterSave.js';

test('afterSave never fails, and does not wait for long', async () => {
  vi.useFakeTimers();
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const last = vi.fn(async () => {});

  const done = afterSave(
    async () => {
      throw new Error('Faktory is down');
    },
    () => new Promise(() => {}),
    last,
  );
  await vi.advanceTimersByTimeAsync(3000);

  await expect(done).resolves.toBeUndefined();
  expect(last).toHaveBeenCalled();
});
