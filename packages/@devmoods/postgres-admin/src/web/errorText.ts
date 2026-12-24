import { HttpError } from '@devmoods/fetch';

/** If the API can not use the request, and trying again does not help. */
export function isBadRequest(error: unknown) {
  return error instanceof HttpError && error.response.status === 400;
}

/** What the API says is wrong, or else the message of the error. */
export function getErrorText(error: unknown): string {
  const problem = error instanceof HttpError ? error.response.jsonData : null;

  // A 400 has a `reason`, and the other 4xx a `detail`.
  for (const text of [problem?.reason, problem?.detail]) {
    if (typeof text === 'string' && text) {
      return text;
    }
  }

  return error instanceof Error ? error.message : String(error);
}
