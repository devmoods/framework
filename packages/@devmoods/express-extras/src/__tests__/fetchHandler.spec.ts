import * as http from 'node:http';
import { type AddressInfo } from 'node:net';
import { gzipSync } from 'node:zlib';

import bodyParser from 'body-parser';

import { errorHandler } from '../errors.js';
import { getLogger } from '../logger.js';
import { before, jsonParser, rawParser } from '../middleware.js';
import { createRouter, type TypedRouter } from '../router.js';
import {
  createFetchRequest,
  fetchHandler,
  type FetchHandler,
} from '../webapi.js';

/** Runs an app with `before()` on a free port, and gives its URL. */
async function serve(setup: (app: TypedRouter) => void) {
  const app = createRouter();
  app.use(before());
  setup(app);
  app.use(errorHandler());
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  onTestFinished(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const mount = (handler: FetchHandler) =>
  serve((app) => {
    app.all('/fate{/*rest}', fetchHandler(handler));
  });

/** A body that sends `first`, and then waits until it is cancelled. */
function endlessBody(first: string) {
  const cancelled = Promise.withResolvers<unknown>();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(first));
    },
    cancel: cancelled.resolve,
  });
  return { body, cancelled: cancelled.promise };
}

describe('fetchHandler()', () => {
  test('gives the handler the JSON body that before() parsed', async () => {
    const seen: { url: string; method: string; body: unknown }[] = [];
    const url = await mount(async (request) => {
      seen.push({
        url: new URL(request.url).pathname,
        method: request.method,
        body: await request.json(),
      });
      return Response.json({ ok: true }, { status: 201 });
    });

    const response = await fetch(`${url}/fate/a/b`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Ola', emoji: '😀' }),
    });

    expect(response.status).toEqual(201);
    expect(await response.json()).toEqual({ ok: true });
    expect(seen).toEqual([
      { url: '/fate/a/b', method: 'POST', body: { name: 'Ola', emoji: '😀' } },
    ]);
  });

  test('sends a body that is not JSON as it came', async () => {
    let seen: string | undefined;
    const url = await mount(async (request) => {
      seen = await request.text();
      return new Response(null, { status: 204 });
    });

    const response = await fetch(`${url}/fate`, {
      method: 'PUT',
      headers: { 'content-type': 'text/plain' },
      body: 'not { json',
    });

    expect(response.status).toEqual(204);
    expect(seen).toEqual('not { json');
  });

  test('sends the status, the headers and every Set-Cookie', async () => {
    const url = await serve((app) => {
      app.all(
        '/fate',
        (req, res, next) => {
          res.append('Set-Cookie', 'before=1; Path=/');
          next();
        },
        fetchHandler(() => {
          const headers = new Headers({
            'content-type': 'text/plain',
            'x-a': '1',
            connection: 'close',
          });
          headers.append('x-a', '2');
          headers.append('set-cookie', 'a=1; Path=/');
          headers.append('set-cookie', 'b=2; Path=/');
          return new Response('hello', {
            status: 418,
            statusText: 'Teapot',
            headers,
          });
        }),
      );
    });

    const response = await fetch(`${url}/fate`);

    expect(response.status).toEqual(418);
    expect(response.statusText).toEqual('Teapot');
    expect(response.headers.get('x-a')).toEqual('1, 2');
    expect(response.headers.get('content-type')).toEqual('text/plain');
    // Hop-by-hop headers are for the connection, so Node sets them
    expect(response.headers.get('connection')).toEqual('keep-alive');
    expect(response.headers.getSetCookie()).toEqual([
      // The anonymous cookie from before()
      expect.stringMatching(/^aid=/),
      'before=1; Path=/',
      'a=1; Path=/',
      'b=2; Path=/',
    ]);
    expect(await response.text()).toEqual('hello');
  });

  test('sends a stream as it comes', async () => {
    const next = Promise.withResolvers<void>();
    const url = await mount(
      () =>
        new Response(
          new ReadableStream({
            async start(controller) {
              await next.promise;
              controller.enqueue(new TextEncoder().encode('data: 1\n\n'));
              controller.close();
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } },
        ),
    );

    // The headers come before the first event
    const response = await fetch(`${url}/fate/live`);

    expect(response.headers.get('content-type')).toEqual('text/event-stream');

    next.resolve();

    expect(await response.text()).toEqual('data: 1\n\n');
  });

  test('cancels the stream, and logs no error, when the client goes away', async () => {
    const error = vi.spyOn(getLogger(), 'error');
    const debug = vi.spyOn(getLogger(), 'debug');
    const { body, cancelled } = endlessBody('data: 1\n\n');
    let signal: AbortSignal | undefined;
    const url = await mount((request) => {
      signal = request.signal;
      return new Response(body, {
        headers: { 'content-type': 'text/event-stream' },
      });
    });

    const response = await fetch(`${url}/fate/live`);
    const reader = response.body!.getReader();
    await reader.read();
    await reader.cancel();

    await cancelled;
    await vi.waitFor(() =>
      expect(debug).toHaveBeenCalledWith(
        'The client closed the response stream',
      ),
    );

    expect(signal!.aborted).toBe(true);
    expect(error).not.toHaveBeenCalled();
  });

  test('logs and cuts the response when the stream fails', async () => {
    const error = vi.spyOn(getLogger(), 'error').mockReturnValue(undefined);
    const url = await mount(
      () =>
        new Response(
          new ReadableStream({
            pull(controller) {
              controller.enqueue(new TextEncoder().encode('data: 1\n\n'));
              controller.error(new Error('the stream broke'));
            },
          }),
        ),
    );

    const response = await fetch(`${url}/fate`);

    expect(response.status).toEqual(200);
    await expect(response.text()).rejects.toThrow();
    expect(error).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'the stream broke' }),
      'The response stream failed',
    );
  });

  test('sends no body to HEAD, and cancels it', async () => {
    const { body, cancelled } = endlessBody('hello');
    const url = await mount(() => new Response(body, { status: 200 }));

    const response = await fetch(`${url}/fate`, { method: 'HEAD' });

    expect(response.status).toEqual(200);
    expect(await response.text()).toEqual('');

    await cancelled;
  });

  test('answers HEAD also when the body is locked and cannot be cancelled', async () => {
    const url = await mount(() => {
      const response = new Response('hello', { status: 200 });
      response.body!.getReader();
      return response;
    });

    const response = await fetch(`${url}/fate`, { method: 'HEAD' });

    expect(response.status).toEqual(200);
  });

  test.each([
    ['throws', () => Promise.reject(new Error('fate broke'))],
    ['gives no Response', () => ({ status: 200 }) as unknown as Response],
  ])('gives the error to the error handler when it %s', async (_, handler) => {
    const error = vi.spyOn(getLogger(), 'error').mockReturnValue(undefined);
    const url = await mount(handler);

    const response = await fetch(`${url}/fate`);

    expect(response.status).toEqual(500);
    expect(error).toHaveBeenCalledOnce();
  });

  test('works as plain middleware too', async () => {
    const url = await serve((app) => {
      app.use(
        '/hono',
        fetchHandler(() => new Response('hi')),
      );
    });

    const response = await fetch(`${url}/hono/x`);

    expect(await response.text()).toEqual('hi');
  });
});

describe('createFetchRequest() after a body parser', () => {
  async function capture(
    parser: ReturnType<typeof jsonParser>,
    init: RequestInit,
    bodyAfterParsing?: string,
  ) {
    let seen: { bodies: string[]; headers: Headers } | undefined;
    const app = createRouter();
    app.use(parser);
    app.use(async (req, res) => {
      // Twice, to show that each `Request` gets the body
      const first = createFetchRequest(req, res, { bodyAfterParsing });
      const second = createFetchRequest(req, res);
      seen = {
        bodies: [
          first.body === null ? '<none>' : await first.text(),
          second.body === null ? '<none>' : await second.text(),
        ],
        headers: first.headers,
      };
      res.status(204).end();
    });
    const server = http.createServer(app);
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    try {
      const { port } = server.address() as AddressInfo;
      const response = await fetch(`http://127.0.0.1:${port}/`, {
        method: 'POST',
        ...init,
      });

      expect(response.status).toEqual(204);
    } finally {
      server.closeAllConnections();
      server.close();
    }
    return seen!;
  }

  test.each(['{"name":"Åse"}', ''])(
    'can send %j after parsing without replacing the saved bytes',
    async (body) => {
      const original = '{ "name": "Ola" }';
      const seen = await capture(
        jsonParser(),
        { headers: { 'content-type': 'application/json' }, body: original },
        body,
      );

      expect(seen.bodies).toEqual([body, original]);
      expect(seen.headers.get('content-length')).toEqual(
        String(Buffer.byteLength(body)),
      );
    },
  );

  test('keeps the stream when the parser skipped the body', async () => {
    const url = await serve((app) => {
      app.post('/', async (req, res) => {
        const request = createFetchRequest(req, res, {
          bodyAfterParsing: '{}',
        });
        res.end(await request.text());
      });
    });

    const response = await fetch(url, { method: 'POST', body: 'plain text' });

    expect(await response.text()).toBe('plain text');
  });

  test('gives the bytes with the Content-Encoding undone', async () => {
    const json = JSON.stringify({ a: 'å' });
    const seen = await capture(jsonParser(), {
      headers: {
        'content-type': 'application/json',
        'content-encoding': 'gzip',
      },
      body: gzipSync(json),
    });

    expect(seen.bodies).toEqual([json, json]);
    expect(seen.headers.get('content-encoding')).toEqual(null);
    expect(seen.headers.get('content-length')).toEqual(
      String(Buffer.byteLength(json)),
    );
  });

  test('keeps the bytes from rawParser() and still calls verify', async () => {
    const verify = vi.fn();
    const seen = await capture(rawParser({ verify }), {
      headers: { 'content-type': 'application/octet-stream' },
      body: 'raw bytes',
    });

    expect(seen.bodies).toEqual(['raw bytes', 'raw bytes']);
    expect(verify).toHaveBeenCalledOnce();
  });

  test('gives no body after a parser that does not keep the bytes', async () => {
    const seen = await capture(bodyParser.json(), {
      headers: { 'content-type': 'application/json' },
      body: '{"a":1}',
    });

    expect(seen.bodies).toEqual(['<none>', '<none>']);
    expect(seen.headers.get('content-length')).toEqual(null);
  });
});
