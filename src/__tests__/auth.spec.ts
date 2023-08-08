import { expect, test } from 'vitest';

import { createAuthToken } from '../auth.js';

test('createAuthToken', async () => {
  const first = createAuthToken({});
  await new Promise((resolve) => setTimeout(resolve, 1000));
  const second = createAuthToken({});

  expect(first).not.toEqual(second);
});
