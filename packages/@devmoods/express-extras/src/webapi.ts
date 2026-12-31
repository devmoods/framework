import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { type ReadableStream as NodeReadableStream } from 'node:stream/web';

import { getRawBody } from './http/rawBody.js';
import {
  type NextFunction,
  type Request as HttpRequest,
  type Response as HttpResponse,
} from './http/types.js';
import { getLogger } from './logger.js';

export function createFetchHeaders(
  requestHeaders: HttpRequest['headers'],
): Headers {
  return copyHeaders(Object.entries(requestHeaders));
}

function copyHeaders(
  entries: [string, string | string[] | undefined][],
  headers = new Headers(),
) {
  for (const [key, values] of entries) {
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
  req: HttpRequest,
  res: HttpResponse,
  options: {
    /** UTF-8 text to send if a parser has already read the request stream. */
    bodyAfterParsing?: string;
  } = {},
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

  // `duplex` is required by Node for streaming bodies but missing from the DOM types
  const init: RequestInit & { duplex?: 'half' } = {
    method: req.method,
    signal: controller.signal,
  };

  const method = req.method.toUpperCase();
  const canHaveBody = method !== 'GET' && method !== 'HEAD';
  const streaming = canHaveBody && !req.readableDidRead;
  const entries = Object.entries(req.headers);

  // Validate before taking the stream. For arrays, let Request normalize
  // the joined values and keep each Set-Cookie separate.
  if (streaming || entries.some(([, value]) => Array.isArray(value))) {
    init.headers = copyHeaders(entries);
  }

  const parsed = canHaveBody && !streaming;
  const body = parsed
    ? (options.bodyAfterParsing ?? getRawBody(req))
    : undefined;
  if (streaming) {
    init.body = Readable.toWeb(req) as ReadableStream<Uint8Array>;
    init.duplex = 'half';
  } else if (body !== undefined) {
    // `Request` copies the bytes, so each one gets its own body.
    init.body = body as string | Uint8Array<ArrayBuffer>;
  }

  const request = new Request(url.href, init);
  const { headers } = request;
  if (!init.headers) {
    // Fill the Request directly so Node does not copy and validate them twice.
    copyHeaders(entries, headers);
  }

  for (const name of HOP_BY_HOP_HEADERS) {
    headers.delete(name);
  }

  if (parsed) {
    // Our parsers keep the bytes after undoing Content-Encoding.
    headers.delete('content-encoding');
    if (body !== undefined) {
      headers.set('content-length', String(Buffer.byteLength(body)));
    } else {
      headers.delete('content-length');
    }
  }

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

  return request;
}

/**
 * Sends a Fetch `Response`: the status, the headers (every `Set-Cookie` too)
 * and the body. A body that is a stream is sent as it comes, like server-sent
 * events. When the client goes away, the body is cancelled, and nothing is
 * logged at error level.
 */
export async function sendFetchResponse(
  res: HttpResponse,
  response: Response,
): Promise<void> {
  res.statusCode = response.status;
  if (response.statusText) {
    res.statusMessage = response.statusText;
  }
  for (const [name, value] of response.headers) {
    if (name !== 'set-cookie' && !HOP_BY_HOP_HEADERS.includes(name)) {
      res.setHeader(name, value);
    }
  }
  // Appended, so cookies set before (like the CSRF cookie) are kept.
  for (const cookie of response.headers.getSetCookie()) {
    res.append('Set-Cookie', cookie);
  }

  const { body } = response;
  if (!body || res.req.method === 'HEAD') {
    // Lets the handler clean up a body that is not sent.
    await body?.cancel().catch(() => {});
    res.end();
    return;
  }

  // Sends the headers now, and not with the first chunk of the body, so an
  // event stream opens in the browser before the first event.
  res.flushHeaders();
  try {
    await pipeline(Readable.fromWeb(body as NodeReadableStream), res);
  } catch (error) {
    // The client went away. `pipeline()` has cancelled the body.
    if (
      (error as NodeJS.ErrnoException).code === 'ERR_STREAM_PREMATURE_CLOSE'
    ) {
      getLogger().debug('The client closed the response stream');
      return;
    }
    // The status is sent, so all there is to do is to cut the response.
    getLogger().error(error as Error, 'The response stream failed');
    res.destroy();
  }
}

/**
 * A handler that takes a Fetch `Request` and gives a `Response`, like
 * Hono's `app.fetch`.
 */
export type FetchHandler = (request: Request) => Response | Promise<Response>;

/**
 * Mounts a Fetch handler. The handler gets the request as a `Request`, also
 * the body when `before()` has parsed it, and its `Response` is sent with
 * `sendFetchResponse()`.
 *
 * The `Request` has the full URL, so a handler mounted on a path must know
 * that path (like `basePath` in Hono).
 *
 * ```ts
 * router.all('/fate{/*rest}', fetchHandler((request) => fate.handleRequest(request)));
 * ```
 */
export function fetchHandler(handler: FetchHandler) {
  return async (req: HttpRequest, res: HttpResponse, next: NextFunction) => {
    try {
      const response = await handler(createFetchRequest(req, res));
      if (!(response instanceof Response)) {
        throw new TypeError(
          `fetchHandler(): the handler must give a Response, not ${typeof response}`,
        );
      }
      await sendFetchResponse(res, response);
    } catch (error) {
      next(error);
    }
  };
}
