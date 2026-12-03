import { createFetch, HttpError } from '@devmoods/fetch';
import { data, redirect } from 'react-router';

const getCsrfToken = () =>
  import.meta.env.SSR
    ? ''
    : (document
        .querySelector('meta[name="csrf-token"]')
        ?.getAttribute('content') ?? '');

export const fetch = createFetch({
  headers: {
    Accept: 'application/json',
    'X-CSRF-Token': getCsrfToken(),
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

interface Problem {
  detail?: string;
  reason?: string | Record<string, string[] | Record<string, string[]>>;
}

/** The first validation message in a problem, or else what it says itself. */
function getProblemMessage({ detail, reason }: Problem) {
  if (typeof reason === 'string') {
    return reason;
  }
  const messages = Object.values(reason ?? {}).flatMap((value) =>
    Object.values(value).flat(),
  );
  return messages[0] ?? detail;
}

/** A message for the user from a failed request. */
export function getErrorMessage(error: unknown) {
  if (error instanceof HttpError) {
    const problem = error.response.jsonData as Problem | undefined;
    return (problem && getProblemMessage(problem)) || 'Something went wrong';
  }
  return 'Could not reach the server';
}
