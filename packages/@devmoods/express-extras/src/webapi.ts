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
    if (key.startsWith(':')) {
      continue;
    }
    if (values) {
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
  const host = req.get('host') || 'localhost';
  const origin = `${req.protocol}://${host}`;
  const rawUrl = req.originalUrl || req.url;
  // Set pathname and search on an origin-anchored URL so protocol-relative
  // paths like `//evil.com/path` can never replace the host.
  const url = new URL(origin);
  const queryIndex = rawUrl.indexOf('?');
  if (queryIndex === -1) {
    url.pathname = rawUrl;
  } else {
    url.pathname = rawUrl.slice(0, queryIndex);
    url.search = rawUrl.slice(queryIndex);
  }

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

  if (res.destroyed && !res.writableFinished) {
    controller.abort();
  } else {
    const onFinish = () => {
      res.off('close', onClose);
      controller = null;
    };
    const onClose = () => {
      res.off('finish', onFinish);
      controller?.abort();
    };
    res.once('finish', onFinish);
    res.once('close', onClose);
  }

  const method = req.method.toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') {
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
