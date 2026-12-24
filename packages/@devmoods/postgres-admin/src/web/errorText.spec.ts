import { HttpError, type HttpResponse } from '@devmoods/fetch';

import { getErrorText, isBadRequest } from './errorText.js';

function createHttpError(jsonData: unknown, status = 400) {
  const response: HttpResponse<unknown> = new Response(null, { status });
  response.jsonData = jsonData;

  return new HttpError(response);
}

test('gives the reason from the API, or else the message', () => {
  expect(getErrorText(createHttpError({ reason: 'Invalid filter x' }))).toEqual(
    'Invalid filter x',
  );
  expect(
    getErrorText(createHttpError({ detail: 'Already cancelled' }, 409)),
  ).toEqual('Already cancelled');
  // A 500 has an empty detail.
  expect(getErrorText(createHttpError({ detail: '' }, 500))).toContain('500');
  // The reason of a query that has the wrong type is an object.
  expect(getErrorText(createHttpError({ reason: { query: {} } }))).toContain(
    '400',
  );
  expect(getErrorText(createHttpError(undefined))).toContain('400');
  expect(getErrorText(new Error('Failed to fetch'))).toEqual('Failed to fetch');
  expect(getErrorText('other')).toEqual('other');
});

test('only a 400 is a bad request', () => {
  expect(isBadRequest(createHttpError(undefined))).toEqual(true);
  expect(isBadRequest(createHttpError(undefined, 500))).toEqual(false);
  expect(isBadRequest(new Error('Failed to fetch'))).toEqual(false);
});
