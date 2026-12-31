import { useEffect, useState } from 'react';
import { useFateClient } from 'react-fate';

type RequestParams = Parameters<ReturnType<typeof useFateClient>['request']>;

/**
 * Loads the data of a page, and is true when `useRequest()` can read it.
 *
 * `useRequest()` alone suspends, and React then waits until 300 ms after it
 * showed the fallback before it shows the page, also when the data came long
 * before. So show the spinner while this is false, and call `useRequest()`
 * with the same request and options in a component that renders after it.
 * It shares the request made here.
 *
 * Throws when the request fails, like `useRequest()`. Only reads `request`
 * on the first render: give the component a new `key` for another request.
 */
export function useIsLoaded(
  request: RequestParams[0],
  options?: RequestParams[1],
) {
  const client = useFateClient();
  const [pending] = useState(() => {
    const cached = client.observeRequest(request, { mode: 'cache-only' });
    return cached.getSnapshot().data === undefined
      ? client.request(request, options)
      : null;
  });
  const [result, setResult] = useState<{ error?: unknown } | null>(
    pending ? null : {},
  );

  useEffect(() => {
    pending?.then(
      () => setResult({}),
      (error: unknown) => setResult({ error }),
    );
  }, [pending]);

  if (result && 'error' in result) {
    throw result.error;
  }
  return result !== null;
}
