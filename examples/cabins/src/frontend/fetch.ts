import { createFetch, HttpError } from '@devmoods/fetch';
import { data, redirect } from 'react-router';

const getCsrfToken = () =>
  import.meta.env.SSR
    ? ''
    : (document
        .querySelector('meta[name="csrf-token"]')
        ?.getAttribute('content') ?? '');

/** On the server, the app calls its own API. */
const getServerUrl = () =>
  process.env.API_URL ?? `http://localhost:${process.env.PORT}`;

export const fetch = createFetch({
  headers: {
    Accept: 'application/json',
    'X-CSRF-Token': getCsrfToken(),
  },
  timeout: 20000,
  getRootUrl: import.meta.env.SSR
    ? () => `${getServerUrl()}/api/v1`
    : () => '/api/v1',
});

/**
 * Get data in a route loader. Loaders run on the server for the first page,
 * and in the browser after that. On the server the cookies of the visitor
 * are passed on, so the API knows who it is in both cases.
 */
export async function load<T>(request: Request, path: string): Promise<T> {
  const cookie = import.meta.env.SSR && request.headers.get('cookie');
  try {
    const response = await fetch<T>(path, {
      signal: request.signal,
      headers: cookie ? { cookie } : undefined,
    });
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
