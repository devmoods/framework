import { startTimer } from '../index.js';

test('startTimer', async () => {
  const timer = startTimer();
  let duration = timer.getDuration();
  expect(duration).toBeGreaterThan(0);

  await new Promise((resolve) => setTimeout(resolve, 500));

  duration = timer.getDuration();
  expect(duration + 0.001).toBeGreaterThan(0.5);

  timer.reset();

  duration = timer.getDuration();
  expect(duration).toBeLessThan(0.01);
});
