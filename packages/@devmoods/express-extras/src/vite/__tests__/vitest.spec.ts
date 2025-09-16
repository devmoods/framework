import { test } from 'vitest';

test.fails('console.error should fail test', () => {
  console.error(new Error());
});
