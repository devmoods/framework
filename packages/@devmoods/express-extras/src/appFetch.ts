import {
  IncomingMessage,
  ServerResponse,
  type RequestListener,
} from 'node:http';
import { Duplex, Readable } from 'node:stream';

import { requestContext } from './context.js';
import { getRequestOf, markSubrequest } from './subrequest.js';

/**
 * Like the global `fetch()`, but calls the app in this process.
 */
export type AppFetch = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

// Node sets these itself, or they are about the connection.
const SKIPPED_RESPONSE_HEADERS = new Set([
  'connection',
  'keep-alive',
  'transfer-encoding',
]);

// A `Response` with one of these statuses can not have a body.
const NULL_BODY_STATUSES = new Set([204, 205, 304]);

/**
 * A socket that is not connected to anything. Node writes the raw HTTP
 * response to it, and the response body is taken from `res.write()` and
 * `res.end()` instead.
 */
class InProcessSocket extends Duplex {
  remotePort = 0;
  remoteAddress: string;
  encrypted: boolean;

  constructor(remoteAddress: string, encrypted: boolean) {
    super();
    this.remoteAddress = remoteAddress;
    this.encrypted = encrypted;
  }

  /* v8 ignore next -- @preserve: nothing is sent on it */
  override _read() {}

  override _write(
    _chunk: unknown,
    _encoding: BufferEncoding,
    callback: () => void,
  ) {
    callback();
  }

  // For `res.setTimeout()`. There is no connection to time out.
  setTimeout() {
    return this;
  }
}

/**
 * Returns a `fetch()` that calls the app in this process, with no TCP
 * connection and no HTTP parsing. Takes an Express app, or any
 * `(req, res)` handler.
 *
 * The response body streams, so it works for event streams too. The request
 * body is read in full before the app gets the request.
 *
 * Called while handling a request (as in an SSR loader), the call runs as
 * the same visitor: it gets the request id and the logged-in user of that
 * request, so auth does not run again, and the IP address of that request.
 *
 * The app runs in the async context of the caller, so a database
 * transaction of the caller (as in a test) is also the app's.
 */
export function createAppFetch(app: RequestListener): AppFetch {
  return async (input, init) => {
    const request = new Request(input, init);
    // Not `request.signal`: undici holds what links it to this signal
    // weakly, so after a GC it may not abort.
    const signal =
      init?.signal ?? (input instanceof Request ? input.signal : undefined);
    const parentStore = requestContext.getStore();
    const body =
      request.body == null
        ? undefined
        : Buffer.from(await request.arrayBuffer());

    return dispatch(app, request, signal ?? undefined, body, parentStore);
  };
}

function dispatch(
  app: RequestListener,
  request: Request,
  signal: AbortSignal | undefined,
  body: Buffer | undefined,
  parentStore: Map<string, any> | undefined,
): Promise<Response> {
  const url = new URL(request.url);
  const socket = new InProcessSocket(
    getParentIp(parentStore) ?? '127.0.0.1',
    url.protocol === 'https:',
  );

  // `res.destroy(error)` passes the error to the socket. Like Node's server,
  // take it here; the response sees 'close' before the end.
  socket.on('error', () => {});

  const req = new IncomingMessage(socket as any);
  req.method = request.method;
  req.url = `${url.pathname}${url.search}`;
  req.httpVersion = '1.1';
  req.httpVersionMajor = 1;
  req.httpVersionMinor = 1;
  // Names are lowercase, and values of the same name are joined.
  const headers: Record<string, string> = Object.fromEntries(request.headers);
  headers.host ??= url.host;
  if (body) {
    headers['content-length'] = String(body.length);
    req.push(body);
  }
  req.headers = headers;

  for (const name of Object.keys(headers)) {
    req.rawHeaders.push(name, headers[name]);
  }

  req.push(null);
  req.complete = true;

  if (parentStore) {
    markSubrequest(req, parentStore);
  }

  const res = new ServerResponse(req);
  res.assignSocket(socket as any);

  return new Promise<Response>((resolve, reject) => {
    let settled = false;
    // Whether a reader has the body, and so listens for its errors.
    let hasReader = false;
    const stream = new Readable({
      // The reader wants more, so a writer waiting for 'drain' can go on.
      read: () => res.emit('drain'),
    });

    /**
     * Resolve with the response once the headers are sent. One with no body
     * waits for the app to be done, as there is nothing to read.
     */
    const respond = (done = false) => {
      if (settled || !res.headersSent) {
        return;
      }
      const status = res.statusCode;
      const hasBody =
        request.method !== 'HEAD' && !NULL_BODY_STATUSES.has(status);
      if (!hasBody && !done) {
        return;
      }
      settled = true;
      hasReader = hasBody;
      const response = new Response(
        hasReader
          ? (Readable.toWeb(stream) as ReadableStream<Uint8Array>)
          : null,
        {
          status,
          statusText: res.statusMessage,
        },
      );
      // Passing a Headers object to Response would copy and validate it again.
      appendHeaders(response.headers, (res as any)._header as string);
      // Like a response from fetch(), so cookie jars know where it came from.
      Object.defineProperty(response, 'url', { value: request.url });
      resolve(response);
    };

    const capture = (
      chunk: unknown,
      encoding: BufferEncoding | ((...args: any[]) => void) | undefined,
    ) => {
      respond();
      if (chunk == null || !(res as any)._hasBody) {
        return true;
      }
      const buffer =
        typeof chunk === 'string'
          ? Buffer.from(chunk, typeof encoding === 'string' ? encoding : 'utf8')
          : Buffer.from(chunk as Uint8Array);
      return buffer.length === 0 ? true : stream.push(buffer);
    };

    // Own properties, so they stay when Express swaps the prototype of `res`.
    const { write, end, flushHeaders } = ServerResponse.prototype;
    res.write = function (this: ServerResponse, ...args: any[]) {
      if (this.writableEnded || this.destroyed) {
        return write.apply(this, args as any);
      }
      write.apply(this, args as any);
      return capture(args[0], args[1]);
    } as typeof res.write;
    res.end = function (this: ServerResponse, ...args: any[]) {
      if (this.writableEnded || this.destroyed) {
        return end.apply(this, args as any);
      }
      const chunk = typeof args[0] === 'function' ? undefined : args[0];
      end.apply(this, args as any);
      capture(chunk, args[1]);
      return this;
    } as typeof res.end;
    res.flushHeaders = function (this: ServerResponse) {
      flushHeaders.call(this);
      respond();
    };

    // Like Node's server: 'close' comes after 'finish'.
    res.once('finish', () => {
      socket.destroy();
      req.destroy();
    });

    res.once('close', () => {
      if (res.writableFinished) {
        // After 'close', so what the app does on 'close' (as logging the
        // response) is done when the reader gets the end of the body.
        respond(true);
        stream.push(null);
        return;
      }
      const error = new Error('The app closed the response before the end');
      if (settled) {
        stream.destroy(hasReader ? error : undefined);
      } else {
        settled = true;
        reject(error);
      }
    });

    // The reader went away, as a browser that leaves the page.
    stream.once('close', () => {
      if (!res.writableFinished) {
        socket.destroy();
        req.destroy();
      }
    });

    const onAbort = () => {
      if (!settled) {
        settled = true;
        reject(signal!.reason);
      }
      stream.destroy(hasReader ? signal!.reason : undefined);
    };
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    res.once('close', () => signal?.removeEventListener('abort', onAbort));

    try {
      app(req, res);
    } catch (error) {
      socket.destroy();
      if (!settled) {
        settled = true;
        reject(error);
      }
    }
  });
}

/**
 * The headers in Node's raw header block, as `HTTP/1.1 200 OK\r\nName:
 * value\r\n...`. Node checks names and values, so they have no line breaks.
 */
function appendHeaders(headers: Headers, block: string) {
  let namesWithEmptyValues: Set<string> | undefined;

  for (const line of block.split('\r\n').slice(1)) {
    const colon = line.indexOf(':');
    if (colon <= 0) {
      continue;
    }
    const name = line.slice(0, colon).trim().toLowerCase();
    if (SKIPPED_RESPONSE_HEADERS.has(name)) {
      continue;
    }

    const value = line.slice(colon + 1).trim();
    headers.append(name, value);
    if (value === '' && name !== 'set-cookie') {
      (namesWithEmptyValues ??= new Set()).add(name);
    }
  }

  // An empty last value leaves a trailing space ("one, "). Like copying
  // Headers into Response, set() trims it after all values have been joined.
  // Set-Cookie values stay separate.
  if (namesWithEmptyValues) {
    for (const name of namesWithEmptyValues) {
      headers.set(name, headers.get(name)!);
    }
  }
}

function getParentIp(store: Map<string, any> | undefined) {
  return store && getRequestOf(store)?.ip;
}
