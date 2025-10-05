import { test } from 'vitest';

import { createTransactionWrapper } from '../index.js';

test.fails('console.error should fail test', () => {
  // eslint-disable-next-line no-console
  console.error(new Error());
});

const wrapper = createTransactionWrapper({
  transaction: async (fn) => {
    return await fn();
  },
});

test('toMatchResponse', async () => {
  const response = new Response(JSON.stringify({ foo: 'bar' }), {
    status: 200,
  });
  expect({
    status: response.status,
    body: await response.json(),
  }).toMatchResponse(200, {
    foo: 'bar',
  });
});

test(
  'createTransactionWrapper',
  wrapper(async () => {
    expect(true).toEqual(true);
  }),
);

test.fails(
  'createTransactionWrapper error',
  wrapper(async () => {
    throw new Error();
  }),
);
