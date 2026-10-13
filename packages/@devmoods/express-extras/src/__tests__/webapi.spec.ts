import { EventEmitter } from 'node:events';

import express from 'express';

import { before, route } from '../middleware.js';
import { createTestClient } from '../vitest/index.js';
import { createFetchRequest } from '../webapi.js';

test('createFetchRequest', async () => {
  const app = express();
  app.use(before());

  let expressRequest: express.Request | null = null;
  let expressResponse: express.Response | null = null;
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
    expressRequest as unknown as express.Request,
    expressResponse as unknown as express.Response,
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
    expressRequest as unknown as express.Request,
    expressResponse as unknown as express.Response,
  );
  expect(fetchRequest.method).toEqual('POST');
  expect(fetchRequest.url).toEqual(expect.stringMatching('http://localhost:*'));
  expect(fetchRequest.headers.get('content-type')).toEqual('application/json');
  expect(fetchRequest.headers.get('authorization')).toEqual('Bearer 123456');
  expect(fetchRequest.body).not.toEqual(null);
});

describe('createFetchRequest body', () => {
  let captured: { text: string; headers: Headers } | null = null;

  async function setup() {
    const app = express();
    app.use(express.json({ type: ['application/json', '*/*+json'] }));
    app.use(express.urlencoded({ extended: true }));
    app.use(express.text());
    app.use(express.raw({ type: 'application/octet-stream' }));
    app.all('*', async (req, res) => {
      const fetchRequest = createFetchRequest(req, res);
      captured = {
        text: await fetchRequest.text(),
        headers: fetchRequest.headers,
      };
      res.sendStatus(204);
    });
    return createTestClient(app);
  }

  beforeEach(() => {
    captured = null;
  });

  test.each(['post', 'put'] as const)(
    'serializes parsed JSON bodies on %s',
    async (method) => {
      const client = await setup();
      await client[method]('/', {
        body: JSON.stringify({ a: 1, nested: { b: [1, 2] } }),
      });

      expect(JSON.parse(captured!.text)).toEqual({
        a: 1,
        nested: { b: [1, 2] },
      });
      expect(captured!.headers.get('content-type')).toEqual('application/json');
      expect(captured!.headers.get('content-length')).toEqual(null);
    },
  );

  test('serializes JSON for +json content types', async () => {
    const client = await setup();
    await client.post('/', {
      headers: { 'content-type': 'application/vnd.api+json' },
      body: JSON.stringify({ a: 1 }),
    });

    expect(captured!.text).toEqual('{"a":1}');
  });

  test('matches JSON content types case-insensitively', async () => {
    const client = await setup();
    await client.post('/', {
      headers: { 'content-type': 'Application/JSON' },
      body: '{}',
    });

    expect(captured!.text).toEqual('{}');

    await client.post('/', {
      headers: { 'content-type': 'application/problem+JSON' },
      body: JSON.stringify({ a: 1 }),
    });

    expect(captured!.text).toEqual('{"a":1}');
    expect(captured!.headers.get('content-type')).toEqual(
      'application/problem+JSON',
    );
  });

  test('preserves names of repeated simple urlencoded fields', async () => {
    const app = express();
    app.use(express.urlencoded({ extended: false }));
    app.post('/', async (req, res) => {
      captured = {
        text: await createFetchRequest(req, res).text(),
        headers: new Headers(),
      };
      res.sendStatus(204);
    });
    const client = await createTestClient(app);
    await client.post('/', {
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'tag=a&tag=b',
    });

    expect(captured!.text).toEqual('tag=a&tag=b');
  });

  test('serializes parsed urlencoded bodies', async () => {
    const client = await setup();
    await client.post('/', {
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'name=Ola&tags[]=a&tags[]=b&user[email]=ola@example.com&items[0][id]=1&empty=',
    });

    const params = new URLSearchParams(captured!.text);
    expect([...params]).toEqual([
      ['name', 'Ola'],
      ['tags', 'a'],
      ['tags', 'b'],
      ['user[email]', 'ola@example.com'],
      ['items[0][id]', '1'],
      ['empty', ''],
    ]);
    expect(captured!.headers.get('content-type')).toEqual(
      'application/x-www-form-urlencoded',
    );
  });

  test('preserves string bodies', async () => {
    const client = await setup();
    await client.post('/', {
      headers: { 'content-type': 'text/plain' },
      body: 'hello',
    });

    expect(captured!.text).toEqual('hello');
  });

  test('preserves Buffer bodies', async () => {
    const client = await setup();
    await client.post('/', {
      headers: { 'content-type': 'application/octet-stream' },
      body: 'binary',
    });

    expect(captured!.text).toEqual('binary');
  });

  test('omits body when no parser matched', async () => {
    const client = await setup();
    await client.post('/', {
      headers: { 'content-type': 'image/png' },
      body: 'unparsed',
    });

    expect(captured!.text).toEqual('');
  });
});

test('createFetchRequest handles missing and custom bodies', async () => {
  const res = new EventEmitter() as unknown as express.Response;
  const makeReq = (body: unknown, headers: Record<string, string> = {}) =>
    ({
      method: 'POST',
      protocol: 'http',
      originalUrl: '/',
      headers: { host: 'localhost', ...headers },
      get: () => 'localhost',
      body,
    }) as unknown as express.Request;

  expect(createFetchRequest(makeReq(undefined), res).body).toEqual(null);

  const fetchRequest = createFetchRequest(
    makeReq({ a: 1, skip: null }, { 'transfer-encoding': 'chunked' }),
    res,
  );
  expect(await fetchRequest.text()).toEqual('{"a":1,"skip":null}');
  expect(fetchRequest.headers.get('content-type')).toEqual('application/json');
  expect(fetchRequest.headers.get('transfer-encoding')).toEqual(null);

  const formRequest = createFetchRequest(
    makeReq(
      { a: 1, skip: null },
      { 'content-type': 'application/x-www-form-urlencoded' },
    ),
    res,
  );
  expect(await formRequest.text()).toEqual('a=1');
});
