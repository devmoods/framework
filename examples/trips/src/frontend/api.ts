import { createFetch, HttpError } from '@devmoods/fetch';

/**
 * The CSRF token. It is not in the page, since the page is stored on the
 * device and the same for everybody. It is fetched before the first change.
 */
let csrfToken: Promise<string> | undefined;

function getCsrfToken() {
  csrfToken ??= fetch('/api/v1/csrf')
    .then(async (response) => {
      if (!response.ok) {
        throw new Error(`No CSRF token: ${response.status}`);
      }
      return ((await response.json()) as { token: string }).token;
    })
    .catch((error: unknown) => {
      // Offline, for example. Try again the next time.
      csrfToken = undefined;
      throw error;
    });
  return csrfToken;
}

const isChange = (method: string | undefined) =>
  method !== undefined && method !== 'GET';

async function send(input: Request) {
  const request = input.clone();
  request.headers.set('X-CSRF-Token', await getCsrfToken());
  return fetch(request);
}

/**
 * `fetch` with the CSRF token. The sync client uses it too. The cookie that
 * belongs to the token can be gone, so get a new one once.
 */
export const csrfFetch: typeof fetch = async (url, init) => {
  const request = new Request(url, init);
  if (!isChange(request.method)) {
    return fetch(request);
  }
  const response = await send(request);
  if (response.status !== 403) {
    return response;
  }
  csrfToken = undefined;
  return send(request);
};

const apiFetch = createFetch({
  fetch: csrfFetch,
  getRootUrl: () => '/api/v1',
  timeout: 15_000,
  // The app does not wait for the network, so do not retry for long.
  retryOn: () => () => false,
});

export async function api<T = void>(
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  path: string,
  body?: unknown,
): Promise<T> {
  const response = await apiFetch<T>(path, {
    method,
    body: body === undefined ? undefined : JSON.stringify(body),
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
  const problem = error.response.jsonData as { detail?: string } | undefined;
  return problem?.detail || 'Something went wrong';
}
