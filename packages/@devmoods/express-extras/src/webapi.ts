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

const OMITTED_REQUEST_HEADERS = [
  'content-length',
  'content-encoding',
  'transfer-encoding',
  'connection',
  'keep-alive',
  'proxy-connection',
  'te',
  'trailer',
  'upgrade',
];

function serializeBody(body: unknown, headers: Headers): BodyInit | null {
  if (body == null) {
    return null;
  }

  if (typeof body === 'string') {
    return body;
  }

  if (body instanceof Uint8Array) {
    return body as Uint8Array<ArrayBuffer>;
  }

  const contentType = (headers.get('content-type') ?? '').toLowerCase();

  if (contentType.includes('application/x-www-form-urlencoded')) {
    const params = new URLSearchParams();
    appendFormValue(params, '', body);
    return params;
  }

  if (/[/+]json\b/.test(contentType)) {
    return JSON.stringify(body);
  }

  // No body parser matched, e.g. body-parser leaves an empty `{}` behind
  if (typeof body === 'object' && Object.keys(body).length === 0) {
    return null;
  }

  headers.set('content-type', 'application/json');
  return JSON.stringify(body);
}

function appendFormValue(
  params: URLSearchParams,
  key: string,
  value: unknown,
): void {
  if (value == null) {
    return;
  }

  if (typeof value === 'object') {
    const isArray = Array.isArray(value);
    for (const [k, v] of Object.entries(value)) {
      appendFormValue(
        params,
        // Repeated keys (`tag=a&tag=b`) parse back to arrays with both the
        // simple and the extended (qs) urlencoded parsers
        !key ? k : isArray && typeof v !== 'object' ? key : `${key}[${k}]`,
        v,
      );
    }
    return;
  }

  params.append(key, String(value));
}

export function createFetchRequest(
  req: ExpressRequest,
  res: ExpressResponse,
): Request {
  const origin = `${req.protocol}://${req.get('host')}`;
  /* v8 ignore next -- @preserve */
  const url = new URL(req.originalUrl || req.url, origin);

  let controller: AbortController | null = new AbortController();

  const headers = createFetchHeaders(req.headers);
  // The body is reconstructed below (and was already decoded by any body
  // parser), so length/encoding/hop-by-hop headers would no longer be valid.
  for (const name of OMITTED_REQUEST_HEADERS) {
    headers.delete(name);
  }

  const init: RequestInit = {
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
    init.body = serializeBody(req.body, headers);
  }

  return new Request(url.href, init);
}
