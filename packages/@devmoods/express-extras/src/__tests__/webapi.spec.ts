import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';

import {
  type ConnectMiddleware,
  type Request,
  type Response,
} from '../http/types.js';
import { before, jsonParser, route, urlencodedParser } from '../middleware.js';
import { createRouter } from '../router.js';
import { createTestClient } from '../vitest/index.js';
import { createFetchHeaders, createFetchRequest } from '../webapi.js';

test('createFetchRequest', async () => {
  const app = createRouter();
  app.use(before());

  let expressRequest: Request | null = null;
  let expressResponse: Response | null = null;
  app.get(
    '/',
    route((req, res) => {
      expressResponse = res;
      expressRequest = req;
      return 201;
    }),
  );
  app.post(
    '/',
    route((req, res) => {
      expressResponse = res;
      expressRequest = req;
      return 201;
    }),
  );
  const client = await createTestClient(app);
  await client.get('/');

  let fetchRequest = createFetchRequest(
    expressRequest as unknown as Request,
    expressResponse as unknown as Response,
  );

  expect(fetchRequest.method).toEqual('GET');
  expect(fetchRequest.url).toEqual(expect.stringMatching('http://localhost:*'));
  expect(fetchRequest.body).toEqual(null);

  await client.post('/', {
    headers: {
      Authorization: 'Bearer 123456',
    },
    body: JSON.stringify({ message: 'Hello world!' }),
  });

  fetchRequest = createFetchRequest(
    expressRequest as unknown as Request,
    expressResponse as unknown as Response,
  );

  expect(fetchRequest.method).toEqual('POST');
  expect(fetchRequest.url).toEqual(expect.stringMatching('http://localhost:*'));
  expect(fetchRequest.headers.get('content-type')).toEqual('application/json');
  expect(fetchRequest.headers.get('authorization')).toEqual('Bearer 123456');
  // jsonParser() in before() read the stream, and kept the bytes
  expect(await fetchRequest.json()).toEqual({ message: 'Hello world!' });
  expect(fetchRequest.headers.get('content-length')).toEqual('26');
});

describe('createFetchRequest body', () => {
  let captured: {
    body: string | null;
    form: [string, string][] | null;
    headers: Headers;
  } | null = null;

  async function setup(
    parsers: ConnectMiddleware[] = [jsonParser()],
    read: 'text' | 'formData' = 'text',
  ) {
    const app = createRouter();
    app.use(...parsers);
    app.use(async (req, res) => {
      const fetchRequest = createFetchRequest(req, res);
      captured = { body: null, form: null, headers: fetchRequest.headers };
      if (read === 'formData') {
        captured.form = [];
        for (const [key, value] of await fetchRequest.formData()) {
          captured.form.push([
            key,
            typeof value === 'string'
              ? value
              : `${value.name}:${await value.text()}`,
          ]);
        }
      } else {
        captured.body =
          fetchRequest.body === null ? null : await fetchRequest.text();
      }
      res.status(204).end();
    });
    return createTestClient(app);
  }

  beforeEach(() => {
    captured = null;
  });

  test.each(['post', 'put'] as const)(
    'relays unparsed urlencoded bodies on %s',
    async (method) => {
      const client = await setup([jsonParser()], 'formData');
      await client[method]('/', {
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: 'name=Ola&tag=a&tag=b&emoji=%F0%9F%98%80',
      });

      expect(captured!.form).toEqual([
        ['name', 'Ola'],
        ['tag', 'a'],
        ['tag', 'b'],
        ['emoji', '😀'],
      ]);
    },
  );

  test('relays multipart bodies with files', async () => {
    const client = await setup([jsonParser()], 'formData');
    const formData = new FormData();
    formData.append('title', 'Hello');
    formData.append('file', new Blob(['file contents']), 'a.txt');
    await client.post('/', { body: formData });

    expect(captured!.form).toEqual([
      ['title', 'Hello'],
      ['file', 'a.txt:file contents'],
    ]);
  });

  test('relays text bodies and keeps content-length', async () => {
    const client = await setup();
    await client.post('/', {
      headers: { 'content-type': 'text/plain' },
      body: 'hello',
    });

    expect(captured!.body).toEqual('hello');
    expect(captured!.headers.get('content-length')).toEqual('5');
  });

  test('relays bodies that our body parsers read', async () => {
    const client = await setup([
      jsonParser(),
      urlencodedParser({ extended: true }),
    ]);
    await client.post('/', { body: JSON.stringify({ a: 1 }) });

    expect(captured!.body).toEqual('{"a":1}');
    expect(captured!.headers.get('content-length')).toEqual('7');

    await client.post('/', {
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'a=1',
    });

    expect(captured!.body).toEqual('a=1');
  });

  test('drops hop-by-hop headers', async () => {
    const client = await setup();
    await client.post('/', {
      headers: { 'content-type': 'text/plain', connection: 'keep-alive' },
      body: new Blob(['streamed']).stream(),
      duplex: 'half',
    } as RequestInit);

    expect(captured!.body).toEqual('streamed');
    expect(captured!.headers.get('transfer-encoding')).toEqual(null);
    expect(captured!.headers.get('connection')).toEqual(null);
  });
});

test('createFetchHeaders skips HTTP/2 pseudo-headers and appends array values', () => {
  const headers = createFetchHeaders({
    ':method': 'GET',
    ':path': '/',
    'x-multi': ['a', 'b'],
    'x-single': 'c',
    'x-empty': undefined,
  });

  expect(headers.get('x-multi')).toBe('a, b');
  expect(headers.get('x-single')).toBe('c');
  expect([...headers.keys()]).toEqual(['x-multi', 'x-single']);
});

function makeRequest(headers: Request['headers'], method = 'GET') {
  return {
    protocol: 'https',
    get: () => 'example.com',
    originalUrl: '/',
    method,
    headers,
  } as unknown as Request;
}

test.each(['GET', 'POST'])(
  'writes headers straight to the %s Request after parsing',
  (method) => {
    const req = Object.assign(
      makeRequest({ accept: 'application/json' }, method),
      {
        readableDidRead: true,
      },
    );
    const res = new EventEmitter() as Response;
    const set = vi.spyOn(Headers.prototype, 'set');

    const request = createFetchRequest(req, res, { bodyAfterParsing: '{}' });

    expect(set.mock.contexts[0]).toBe(request.headers);
  },
);

test('createFetchRequest keeps repeated headers and drops connection headers', () => {
  const req = makeRequest({
    ':method': 'GET',
    Connection: 'close',
    'x-tags': ['one', 'two', ''],
    'set-cookie': ['a=1', 'b=2'],
  });
  const res = new EventEmitter() as Response;

  const request = createFetchRequest(req, res);

  expect([...request.headers]).toEqual([
    ['set-cookie', 'a=1'],
    ['set-cookie', 'b=2'],
    ['x-tags', 'one, two,'],
  ]);
});

test('createFetchRequest rejects bad headers before reading the stream', () => {
  const req = makeRequest({ 'x-bad': 'a\nb' }, 'POST');
  const res = new EventEmitter() as Response;
  const toWeb = vi.spyOn(Readable, 'toWeb');

  expect(() => createFetchRequest(req, res)).toThrow(/header value/i);
  expect(toWeb).not.toHaveBeenCalled();
  expect(res.eventNames()).toEqual([]);
});

test('createFetchRequest anchors protocol-relative URLs, handles missing Host, and tracks response lifecycle', () => {
  const makeRes = (props: Record<string, unknown> = {}) =>
    Object.assign(new EventEmitter(), {
      destroyed: false,
      writableFinished: false,
      ...props,
    }) as unknown as Response;

  // Protocol-relative URL must not hijack host
  const req1 = {
    protocol: 'https',
    get: (name: string) => (name === 'host' ? 'example.com' : undefined),
    originalUrl: '//evil.com/login?next=/',
    url: '//evil.com/login?next=/',
    method: 'GET',
    headers: {},
  } as unknown as Request;
  const res1 = makeRes();
  const fetchReq1 = createFetchRequest(req1, res1);

  expect(fetchReq1.url).toBe('https://example.com//evil.com/login?next=/');

  res1.emit('finish');

  expect(fetchReq1.signal.aborted).toBe(false);

  res1.emit('close');

  expect(fetchReq1.signal.aborted).toBe(false);

  // Missing Host falls back to localhost, and premature close aborts signal
  const req2 = {
    protocol: 'http',
    get: () => undefined,
    originalUrl: '',
    url: '/fallback',
    method: 'GET',
    headers: {},
  } as unknown as Request;
  const res2 = makeRes();
  const fetchReq2 = createFetchRequest(req2, res2);

  expect(fetchReq2.url).toBe('http://localhost/fallback');

  res2.emit('close');

  expect(fetchReq2.signal.aborted).toBe(true);

  // Already destroyed response aborts immediately
  const res3 = makeRes({ destroyed: true, writableFinished: false });
  const fetchReq3 = createFetchRequest(req2, res3);

  expect(fetchReq3.signal.aborted).toBe(true);
});
