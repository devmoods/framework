import { HttpError } from '@devmoods/fetch';

/** If the API can not use the request, and trying again does not help. */
export function isBadRequest(error: unknown) {
  return error instanceof HttpError && error.response.status === 400;
}

/** What the API says is wrong, or else the message of the error. */
export function getErrorText(error: unknown): string {
  const reason =
    error instanceof HttpError ? error.response.jsonData?.reason : null;

  if (typeof reason === 'string') {
    return reason;
  }

  return error instanceof Error ? error.message : String(error);
}
