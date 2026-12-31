import {
  createCsrfFetch,
  getProblemMessage,
} from '@devmoods/express-extras/client';
import { createFetch, HttpError } from '@devmoods/fetch';

/**
 * `fetch` with the CSRF token. The token is not in the page, since the page
 * is stored on the device and the same for everybody. It is fetched before
 * the first change, and again when the cookie of the token is gone (a 403).
 * The fate client uses it too.
 */
export const csrfFetch = createCsrfFetch({ url: '/api/v1/csrf' });

/** The next change waits for this request, or tries again if it has failed. */
export function preloadCsrfToken() {
  void csrfFetch.preloadToken().catch(() => {});
}

const apiFetch = createFetch({
  fetch: csrfFetch,
  getRootUrl: () => '/api/v1',
  timeout: 15_000,
  retryOn: () => () => false,
});

export async function api<T = void>(
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  path: string,
  body?: unknown,
  signal?: AbortSignal,
): Promise<T> {
  const response = await apiFetch<T>(path, {
    method,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal,
  });
  return response.jsonData as T;
}

export function getStatus(error: unknown) {
  return error instanceof HttpError ? error.response.status : undefined;
}

export function getErrorMessage(error: unknown) {
  if (!(error instanceof HttpError)) {
    return 'No contact with the server. Are you online?';
  }
  return getProblemMessage(error.response.jsonData) ?? 'Something went wrong';
}
