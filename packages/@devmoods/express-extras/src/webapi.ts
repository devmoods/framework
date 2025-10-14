import {
  type Request as ExpressRequest,
  type Response as ExpressResponse,
} from 'express';

export function createFetchHeaders(
  requestHeaders: ExpressRequest['headers'],
): Headers {
  const headers = new Headers();

  for (const [key, values] of Object.entries(requestHeaders)) {
    if (values) {
      /* c8 ignore next 4 */
      if (Array.isArray(values)) {
        for (const value of values) {
          headers.append(key, value);
        }
      } else {
        headers.set(key, values);
      }
    }
  }

  return headers;
}

export function createFetchRequest(
  req: ExpressRequest,
  res: ExpressResponse,
): Request {
  const origin = `${req.protocol}://${req.get('host')}`;
  /* c8 ignore next 1 */
  const url = new URL(req.originalUrl || req.url, origin);

  let controller: AbortController | null = new AbortController();

  const init: RequestInit = {
    method: req.method,
    headers: createFetchHeaders(req.headers),
    signal: controller.signal,
  };

  /* c8 ignore next 6 */
  res.on('finish', () => {
    controller = null;
  });
  res.on('close', () => {
    controller?.abort();
  });

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    init.body = req.body;
  }

  return new Request(url.href, init);
}
