import { Readable } from 'node:stream';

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

const HOP_BY_HOP_HEADERS = [
  'connection',
  'keep-alive',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
];

export function createFetchRequest(
  req: ExpressRequest,
  res: ExpressResponse,
): Request {
  const origin = `${req.protocol}://${req.get('host')}`;
  /* v8 ignore next -- @preserve */
  const url = new URL(req.originalUrl || req.url, origin);

  let controller: AbortController | null = new AbortController();

  const headers = createFetchHeaders(req.headers);
  for (const name of HOP_BY_HOP_HEADERS) {
    headers.delete(name);
  }

  // `duplex` is required by Node for streaming bodies but missing from the DOM types
  const init: RequestInit & { duplex?: 'half' } = {
    method: req.method,
    headers,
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
    if (req.readableDidRead) {
      // A body parser (e.g. express.json()) already consumed the stream, so
      // the raw body is gone. Send none rather than a lossy reconstruction.
      headers.delete('content-length');
      headers.delete('content-encoding');
    } else {
      init.body = Readable.toWeb(req) as ReadableStream<Uint8Array>;
      init.duplex = 'half';
    }
  }

  return new Request(url.href, init);
}
