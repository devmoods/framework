import { expect, test } from 'vitest';

import { readTables } from '../structure.js';

test('readTables', async () => {
  const tables = await readTables();
  expect(tables).toBeDefined();
});
