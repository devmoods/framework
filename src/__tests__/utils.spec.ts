import { expect, test } from 'vitest';

import { startTimer } from '../utils.js';

test('startTimer', async () => {
  const timer = startTimer();
  let duration = timer.getDuration();
  expect(duration).toBeGreaterThan(0);

  await new Promise((resolve) => setTimeout(resolve, 500));

  duration = timer.getDuration();
  expect(duration).toBeGreaterThan(0.5);
});
