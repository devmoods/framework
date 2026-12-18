import {
  createCsrfFetch,
  getProblemMessage,
} from '@devmoods/express-extras/client';
import { createFetch, HttpError } from '@devmoods/fetch';
import { data, redirect } from 'react-router';

/** The server puts the CSRF token in a `<meta>` tag in the page. */
const csrfFetch = createCsrfFetch({
  token: () =>
    import.meta.env.SSR
      ? ''
      : (document
          .querySelector('meta[name="csrf-token"]')
          ?.getAttribute('content') ?? ''),
});

export const fetch = createFetch({
  fetch: csrfFetch,
  headers: {
    Accept: 'application/json',
  },
  timeout: 20000,
  // `load()` gives full URLs on the server
  getRootUrl: () => (import.meta.env.SSR ? '' : '/api/v1'),
});

/**
 * On the server, loaders call the app in the same process, with no HTTP
 * request. Set by `entry-server.tsx`.
 */
let serverFetch: typeof globalThis.fetch | undefined;

export function setServerFetch(appFetch: typeof globalThis.fetch) {
  serverFetch = appFetch;
}

/**
 * Get data in a route loader. Loaders run on the server for the first page,
 * and in the browser after that. On the server the call runs as the visitor
 * of the page, so the API knows who it is in both cases.
 */
export async function load<T>(request: Request, path: string): Promise<T> {
  try {
    const response = await fetch<T>(
      // On the server, a full URL, from the page this loader is for
      import.meta.env.SSR ? new URL(`/api/v1${path}`, request.url).href : path,
      {
        signal: request.signal,
        ...(import.meta.env.SSR && { fetch: serverFetch }),
      },
    );
    return response.jsonData!;
  } catch (error) {
    if (error instanceof HttpError) {
      const { status } = error.response;
      if (status === 401) {
        const { pathname, search } = new URL(request.url);
        throw redirect(
          `/auth/login?next=${encodeURIComponent(pathname + search)}`,
        );
      }
      if (status === 404 || status === 400) {
        // The error page gets it, and the server responds with the status.
        throw data(null, { status: 404 });
      }
    }
    throw error;
  }
}

/** A message for the user from a failed request. */
export function getErrorMessage(error: unknown) {
  if (error instanceof HttpError) {
    return getProblemMessage(error.response.jsonData) ?? 'Something went wrong';
  }
  return 'Could not reach the server';
}
