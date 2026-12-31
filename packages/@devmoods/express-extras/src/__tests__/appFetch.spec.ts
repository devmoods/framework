import { type ServerResponse } from 'node:http';

import { createAppFetch } from '../appFetch.js';
import {
  isSubrequest,
  requestContext,
  useRequestContext,
  useRequestId,
} from '../context.js';
import { createLoggerFactory, getLogger } from '../logger.js';
import { before, route, useCspNonce } from '../middleware.js';
import { createRouter } from '../router.js';

const URL = 'http://localhost/';

test('sends the request to the app, and gives its response', async () => {
  const app = createRouter();
  app.use(before());
  app.post(
    '/echo',
    route((req, res) => {
      res.cookie('a', '1');
      res.cookie('b', '2');
      return [
        201,
        {
          body: req.body,
          query: req.query,
          protocol: req.protocol,
          ip: req.ip,
          host: req.get('host'),
        },
      ];
    }),
  );
  const fetch = createAppFetch(app);

  const response = await fetch('https://example.test/echo?x=1', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ hello: 'world' }),
  });

  expect(response.status).toEqual(201);
  expect(response.statusText).toEqual('Created');
  expect(response.url).toEqual('https://example.test/echo?x=1');
  expect(response.headers.getSetCookie()).toEqual(
    expect.arrayContaining(['a=1; Path=/', 'b=2; Path=/']),
  );
  expect(response.headers.has('connection')).toBe(false);
  expect(response.headers.has('keep-alive')).toBe(false);
  expect(await response.json()).toEqual({
    body: { hello: 'world' },
    query: { x: '1' },
    protocol: 'https',
    ip: '127.0.0.1',
    host: 'example.test',
  });
});

test('takes a Request', async () => {
  const app = createRouter();
  app.put('/', (req, res) => void res.send(req.method));

  const response = await createAppFetch(app)(
    new Request(URL, { method: 'PUT', body: '' }),
  );

  expect(await response.text()).toEqual('PUT');
});

test('lists the final request headers in object key order', async () => {
  const fetch = createAppFetch((req, res) => {
    res.end(JSON.stringify(req.rawHeaders));
  });

  const response = await fetch(URL, {
    method: 'POST',
    headers: [
      ['10', 'ten'],
      ['2', 'two'],
      ['X-Tags', 'one'],
      ['x-tags', 'two'],
      ['__proto__', 'plain'],
      ['X-Empty', ''],
    ],
    body: new TextEncoder().encode('é'),
  });

  expect(await response.json()).toEqual(
    [
      ['2', 'two'],
      ['10', 'ten'],
      ['__proto__', 'plain'],
      ['x-empty', ''],
      ['x-tags', 'one, two'],
      ['host', 'localhost'],
      ['content-length', '2'],
    ].flat(),
  );
});

test('fills rawHeaders without making an array of pairs', async () => {
  const fetch = createAppFetch((req, res) => {
    const pairs = entries.mock.calls.filter(([obj]) => obj === req.headers);
    entries.mockRestore();

    expect(pairs).toHaveLength(0);

    res.writeHead(204).end();
  });
  const entries = vi.spyOn(Object, 'entries');

  await fetch(URL, { headers: { Accept: 'application/json' } });
});

test('keeps headers given to writeHead(), and writes of any type', async () => {
  const app = createRouter();
  app.get('/', (req, res) => {
    res.writeHead(200, { 'X-Head': '1', 'Set-Cookie': ['c=1', 'd=2'] });
    res.write('a');
    res.write('62', 'hex');
    res.write(new Uint8Array([99]), () => {});
    res.write('');
    res.end(Buffer.from('d'), () => {});
  });

  const response = await createAppFetch(app)(URL);

  expect(response.headers.get('x-head')).toEqual('1');
  expect(response.headers.getSetCookie()).toEqual(['c=1', 'd=2']);
  expect(await response.text()).toEqual('abcd');
});

test('appends headers directly to the response', async () => {
  const fetch = createAppFetch((req, res) => {
    res.setHeader('X-Test', 'value');
    res.end();
  });
  const append = vi.spyOn(Headers.prototype, 'append');

  const response = await fetch(URL);

  expect(append.mock.contexts[0]).toBe(response.headers);
});

test('keeps empty header values and trims joined values only at the end', async () => {
  const fetch = createAppFetch((req, res) => {
    res.sendDate = false;
    res.writeHead(200, {
      'X-Empty': '',
      'X-Tags': ['one', '  '],
      'X-Middle': ['first', '', 'last'],
      'Set-Cookie': ['a=1; Path=/', ''],
    });
    res.end();
  });

  const response = await fetch(URL);

  expect([...response.headers]).toEqual([
    ['set-cookie', 'a=1; Path=/'],
    ['set-cookie', ''],
    ['x-empty', ''],
    ['x-middle', 'first, , last'],
    ['x-tags', 'one,'],
  ]);
});

test('gives no body for HEAD and 204, once the app is done', async () => {
  const app = createRouter();
  const closed: string[] = [];
  app.use((req, res, next) => {
    res.once('close', () => closed.push(req.method));
    next();
  });
  app.get('/', (req, res) => void res.send('body'));
  app.delete('/', (req, res) => void res.status(204).end());
  const fetch = createAppFetch(app);

  const head = await fetch(URL, { method: 'HEAD' });

  expect(head.status).toEqual(200);
  expect(head.body).toBeNull();

  const deleted = await fetch(URL, { method: 'DELETE' });

  expect(deleted.status).toEqual(204);
  expect(deleted.body).toBeNull();
  expect(closed).toEqual(['HEAD', 'DELETE']);
});

test('the app is done with the response when the body ends', async () => {
  const app = createRouter();
  let closed = false;
  app.get('/', (req, res) => {
    res.once('close', () => (closed = true));
    res.setTimeout(1000);
    res.end(() => {});
  });

  const response = await createAppFetch(app)(URL);

  expect(await response.text()).toEqual('');
  expect(closed).toBe(true);
});

test('a write after the end is an error for the app, as on a server', async () => {
  const app = createRouter();
  const errors: Error[] = [];
  app.get('/', (req, res) => {
    res.on('error', (error) => errors.push(error));
    res.end('done');
    res.write('more');
    res.end('more');
  });

  const response = await createAppFetch(app)(URL);

  expect(await response.text()).toEqual('done');
  expect(errors.map((error) => (error as any).code)).toContain(
    'ERR_STREAM_WRITE_AFTER_END',
  );
});

test('streams the body, and waits for the reader', async () => {
  const app = createRouter();
  let response: ServerResponse | undefined;
  const drained = Promise.withResolvers<void>();
  app.get('/', (req, res) => {
    response = res;
    res.flushHeaders();
    // More than the reader takes at once
    if (!res.write(Buffer.alloc(64 * 1024))) {
      res.once('drain', drained.resolve);
    }
  });

  const result = await createAppFetch(app)(URL);

  expect(result.status).toEqual(200);

  const reader = result.body!.getReader();
  let read = 0;

  while (read < 64 * 1024) {
    read += (await reader.read()).value!.length;
  }
  await drained.promise;
  response!.end('end');

  expect(new TextDecoder().decode((await reader.read()).value)).toEqual('end');
  expect((await reader.read()).done).toBe(true);
});

test('closes the response when the reader cancels the body', async () => {
  const app = createRouter();
  const closed = Promise.withResolvers<boolean>();
  app.get('/', (req, res) => {
    res.once('close', () => closed.resolve(res.writableFinished));
    res.write('start');
  });

  const response = await createAppFetch(app)(URL);
  await response.body!.cancel();

  await expect(closed.promise).resolves.toBe(false);
});

test('fails when the app closes the response before the end', async () => {
  const app = createRouter();
  app.get('/before', (req, res) => void res.destroy());
  app.get('/after', (req, res) => {
    res.write('start');
    setImmediate(() => res.destroy(new Error('broken')));
  });
  const fetch = createAppFetch(app);

  await expect(fetch(`${URL}before`)).rejects.toThrow(
    'The app closed the response before the end',
  );

  const response = await fetch(`${URL}after`);

  await expect(response.text()).rejects.toThrow(
    'The app closed the response before the end',
  );
});

test('fails when the app throws', async () => {
  const fetch = createAppFetch(() => {
    throw new Error('not an app');
  });

  await expect(fetch(URL)).rejects.toThrow('not an app');
});

test('keeps the response when the app throws after it', async () => {
  const fetch = createAppFetch((req, res) => {
    res.end('sent');
    throw new Error('too late');
  });

  const response = await fetch(URL);

  expect(response.status).toEqual(200);
});

test('an aborted signal stops the request', async () => {
  const app = createRouter();
  const started = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  app.get('/', (req, res) => {
    res.once('close', closed.resolve);
    started.resolve();
  });
  app.get('/stream', (req, res) => void res.write('start'));
  const fetch = createAppFetch(app);

  const aborted = new AbortController();
  aborted.abort(new Error('gone'));

  await expect(fetch(URL, { signal: aborted.signal })).rejects.toThrow('gone');

  const controller = new AbortController();
  const request = fetch(new Request(URL, { signal: controller.signal }));
  await started.promise;
  controller.abort(new Error('left'));

  await expect(request).rejects.toThrow('left');

  await closed.promise;

  const streaming = new AbortController();
  const response = await fetch(`${URL}stream`, { signal: streaming.signal });
  streaming.abort(new Error('left the page'));

  await expect(response.text()).rejects.toThrow('left the page');
});

test('the app logs the response before the reader gets the end', async () => {
  const logs = createLoggerFactory({ level: 'info', outputs: [] });
  const info = vi.spyOn(getLogger('http'), 'info');
  const app = createRouter();
  app.use(before());
  app.get('/', (req, res) => void res.send('ok'));

  const response = await logs.run(() => createAppFetch(app)(URL));
  await response.text();

  expect(info).toHaveBeenCalledWith(
    'http response',
    expect.objectContaining({ path: '/', status: 200 }),
  );
});

describe('a request made while handling another', () => {
  const createApp = () => {
    const app = createRouter();
    app.setTrustProxy(true);
    app.use(before());
    app.get(
      '/inner',
      route((req) => ({
        subrequest: isSubrequest(req),
        requestId: useRequestId(),
        user: useRequestContext('currentUser') ?? null,
        nonce: useCspNonce(),
        ip: req.ip,
      })),
    );
    app.get(
      '/outer',
      route(async () => {
        requestContext.getStore()!.set('currentUser', { id: 'u1' });
        const fetch = createAppFetch(app);
        const inner = await (await fetch(`${URL}inner`)).json();
        return {
          inner,
          requestId: useRequestId(),
          nonce: useCspNonce(),
        };
      }),
    );
    return app;
  };

  test('gets the request id, the user and the IP address of it', async () => {
    const fetch = createAppFetch(createApp());

    const response = await fetch(`${URL}outer`, {
      headers: { 'X-Forwarded-For': '203.0.113.7' },
    });
    const { inner, requestId, nonce } = await response.json();

    expect(inner).toEqual({
      subrequest: true,
      requestId,
      user: { id: 'u1' },
      nonce: expect.any(String),
      ip: '203.0.113.7',
    });
    expect(inner.nonce).not.toEqual(nonce);
  });

  test('is a plain request outside of a request', async () => {
    const fetch = createAppFetch(createApp());

    const inner = await (await fetch(`${URL}inner`)).json();

    expect(inner).toEqual(
      expect.objectContaining({ subrequest: false, user: null }),
    );
  });

  test('is made from a context with no request', async () => {
    const fetch = createAppFetch(createApp());

    const inner = await requestContext.run(
      new Map([['requestId', 'job']]),
      () => fetch(`${URL}inner`).then((response) => response.json()),
    );

    expect(inner).toEqual(
      expect.objectContaining({
        subrequest: true,
        requestId: 'job',
        ip: '127.0.0.1',
      }),
    );
  });
});

test('the package does not export what marks a subrequest', async () => {
  const api = await import('../index.js');

  expect(api).toHaveProperty('createAppFetch');
  expect(api).toHaveProperty('isSubrequest');
  expect(api).not.toHaveProperty('markSubrequest');
  expect(api).not.toHaveProperty('getRequestOf');
});
