import { test } from 'vitest';

import { createTransactionWrapper } from '../index.js';

test.fails('console.error should fail test', () => {
  // oxlint-disable-next-line no-console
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

  await expect({
    status: response.status,
    body: await response.json(),
  }).toMatchResponse(200, {
    foo: 'bar',
  });
});

test('toMatchResponse returns a promise that rejects when it does not match', async () => {
  const promise = expect({ status: 200 }).toMatchResponse(404);

  await expect(promise).rejects.toThrow(
    'Expected response to match status 404',
  );
});

test('toMatchResponse skips body parsing when expectedBody is omitted', async () => {
  const emptyJson = new Response(null, {
    status: 204,
    headers: { 'content-type': 'application/json' },
  });

  await expect(emptyJson).toMatchResponse(204);

  const consumed = new Response('hello', {
    status: 200,
    headers: { 'content-type': 'text/plain' },
  });

  expect(await consumed.text()).toBe('hello');
  await expect(consumed).toMatchResponse(200);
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
