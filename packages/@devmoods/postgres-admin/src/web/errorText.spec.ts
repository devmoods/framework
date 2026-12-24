import { HttpError, type HttpResponse } from '@devmoods/fetch';

import { getErrorText } from './errorText.js';

function createHttpError(jsonData: unknown) {
  const response: HttpResponse<unknown> = new Response(null, { status: 400 });
  response.jsonData = jsonData;

  return new HttpError(response);
}

test('gives the reason from the API, or else the message', () => {
  expect(getErrorText(createHttpError({ reason: 'Invalid filter x' }))).toEqual(
    'Invalid filter x',
  );
  // The reason of a query that has the wrong type is an object.
  expect(getErrorText(createHttpError({ reason: { query: {} } }))).toContain(
    '400',
  );
  expect(getErrorText(createHttpError(undefined))).toContain('400');
  expect(getErrorText(new Error('Failed to fetch'))).toEqual('Failed to fetch');
  expect(getErrorText('other')).toEqual('other');
});
