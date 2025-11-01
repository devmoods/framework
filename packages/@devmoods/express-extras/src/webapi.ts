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
      /* v8 ignore next -- @preserve */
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
  /* v8 ignore next -- @preserve */
  const url = new URL(req.originalUrl || req.url, origin);

  let controller: AbortController | null = new AbortController();

  const init: RequestInit = {
    method: req.method,
    headers: createFetchHeaders(req.headers),
    signal: controller.signal,
  };

  /* v8 ignore next -- @preserve */
  res.on('finish', () => {
    controller = null;
  });

  /* v8 ignore next -- @preserve */
  res.on('close', () => {
    controller?.abort();
  });

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    init.body = req.body;
  }

  return new Request(url.href, init);
}
