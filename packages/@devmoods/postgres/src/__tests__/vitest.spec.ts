import { createPostgres } from '../postgres.js';
import { testIsolation } from '../vitest/index.js';

const postgres = createPostgres();
const isolate = testIsolation(postgres);

test(
  'postgres vitest isolate.db',
  isolate.db(async () => {
    const result = await postgres.query('SELECT 1');
    expect(result.rowCount).toEqual(1);
  }),
);

test(
  'postgres vitest isolate.transaction 1',
  isolate.transaction(async () => {
    const result = await postgres.query('SELECT 1');
    expect(result.rowCount).toEqual(1);
  }),
);

test(
  'postgres vitest isolate.transaction 2',
  isolate.transaction(async () => {
    const result = await postgres.query('SELECT 1');
    expect(result.rowCount).toEqual(1);
  }),
);
