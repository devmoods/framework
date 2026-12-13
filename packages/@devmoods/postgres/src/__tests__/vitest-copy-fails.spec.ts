import { createPostgres } from '../postgres.js';
import { copyDatabase } from '../vitest/database.js';
import { testIsolation } from '../vitest/index.js';

vi.mock(import('../vitest/database.js'), async (importOriginal) => ({
  ...(await importOriginal()),
  copyDatabase: vi.fn().mockRejectedValue(new Error('the copy failed')),
}));

const postgres = createPostgres();
const isolate = testIsolation(postgres);

afterAll(async () => {
  await postgres.end();
});

// The onTestFinished hook of isolate.db must not fail too, with the same error.
test('isolate.db fails with the error of the copy', async () => {
  const run = vi.fn();

  await expect(isolate.db(run)()).rejects.toThrow('the copy failed');
  expect(run).not.toHaveBeenCalled();
});

describe('isolate.db outside a test', () => {
  let error: unknown;

  beforeAll(async () => {
    vi.mocked(copyDatabase).mockClear();
    error = await isolate
      .db(async () => {})()
      .catch((caught: unknown) => caught);
  });

  test('throws before it starts to copy the database', () => {
    expect(error).toEqual(
      new Error('Hook onTestFinished() can only be called inside a test'),
    );
    expect(copyDatabase).not.toHaveBeenCalled();
  });
});
