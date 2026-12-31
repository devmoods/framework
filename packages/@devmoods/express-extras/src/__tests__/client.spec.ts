import { HttpError } from '@devmoods/fetch';
import cookieParser from 'cookie-parser';
import * as tough from 'tough-cookie';

import { createAppFetch } from '../appFetch.js';
import {
  createCsrfFetch,
  createPasskey,
  getPasskey,
  getProblemMessage,
  supportsPasskeys,
} from '../client.js';
import { generateCsrfToken } from '../csrf.js';
import { errorHandler, Forbidden } from '../errors.js';
import { type RequestHandler } from '../http/types.js';
import { after, before } from '../middleware.js';
import { createRouter } from '../router.js';

const TOKEN_URL = 'http://localhost/csrf';

interface Sent {
  method: string;
  url: string;
  token: string | null;
  body: string;
}

/**
 * A fake server: answers the token URL with the next of `tokens`, and a
 * change with `status(token)`.
 */
function fakeFetch({
  tokens = ['t1', 't2', 't3'],
  status = () => 200,
}: {
  tokens?: (string | Response | Error)[];
  status?: (token: string | null) => number;
} = {}) {
  const sent: Sent[] = [];
  let next = 0;
  const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
    const request = new Request(input, init);
    if (request.url === TOKEN_URL) {
      const token = tokens[next++];
      if (token instanceof Error) {
        throw token;
      }
      if (token instanceof Response) {
        return token;
      }
      return Response.json({ token });
    }
    const token = request.headers.get('x-csrf-token');
    sent.push({
      method: request.method,
      url: request.url,
      token,
      body: await request.text(),
    });
    const code = status(token);
    // Like csrf(): a 403 for the token says so
    return code === 403
      ? Response.json({ code: 'csrf_token' }, { status: 403 })
      : new Response(null, { status: code });
  });
  const tokenRequests = () =>
    fetch.mock.calls.filter(([input]) => input === TOKEN_URL).length;
  return { fetch, sent, tokenRequests };
}

describe('createCsrfFetch({ url })', () => {
  test.each(['GET', 'HEAD', 'OPTIONS'])(
    'sends %s without a token',
    async (method) => {
      const server = fakeFetch();
      const csrfFetch = createCsrfFetch({
        url: TOKEN_URL,
        fetch: server.fetch,
      });

      const response = await csrfFetch('http://localhost/a', { method });

      expect(response.status).toBe(200);
      expect(server.sent).toEqual([
        expect.objectContaining({ method, token: null }),
      ]);
      expect(server.tokenRequests()).toBe(0);
    },
  );

  test('fetches the token once, before the first change', async () => {
    const server = fakeFetch();
    const csrfFetch = createCsrfFetch({ url: TOKEN_URL, fetch: server.fetch });

    await Promise.all([
      csrfFetch('http://localhost/a', { method: 'POST', body: 'one' }),
      csrfFetch('http://localhost/b', { method: 'DELETE' }),
    ]);
    await csrfFetch(new Request('http://localhost/c', { method: 'PUT' }));

    expect(server.tokenRequests()).toBe(1);
    // In any order: the body is read with await
    expect(server.sent).toHaveLength(3);
    expect(server.sent).toEqual(
      expect.arrayContaining([
        { method: 'POST', url: 'http://localhost/a', token: 't1', body: 'one' },
        { method: 'DELETE', url: 'http://localhost/b', token: 't1', body: '' },
        { method: 'PUT', url: 'http://localhost/c', token: 't1', body: '' },
      ]),
    );
  });

  test('a change shares a token request started early', async () => {
    const server = fakeFetch();
    const csrfFetch = createCsrfFetch({ url: TOKEN_URL, fetch: server.fetch });

    const preload = csrfFetch.preloadToken();

    expect(server.tokenRequests()).toBe(1);

    await Promise.all([
      preload,
      csrfFetch.preloadToken(),
      csrfFetch('http://localhost/a', { method: 'POST' }),
    ]);

    expect(server.tokenRequests()).toBe(1);
    expect(server.sent).toEqual([expect.objectContaining({ token: 't1' })]);
  });

  test('a failed preload stops a waiting change and the next one retries', async () => {
    const offline = new TypeError('offline');
    const server = fakeFetch({ tokens: [offline, 't1'] });
    const csrfFetch = createCsrfFetch({ url: TOKEN_URL, fetch: server.fetch });

    const preload = csrfFetch.preloadToken();
    const change = csrfFetch('http://localhost/a', { method: 'POST' });

    await Promise.all([
      expect(preload).rejects.toBe(offline),
      expect(change).rejects.toBe(offline),
    ]);

    expect(server.sent).toEqual([]);

    await csrfFetch('http://localhost/a', { method: 'POST' });

    expect(server.sent).toEqual([expect.objectContaining({ token: 't1' })]);
  });

  test('gets a new token and sends the change again once on 403', async () => {
    const server = fakeFetch({
      status: (token) => (token === 't1' ? 403 : 200),
    });
    const csrfFetch = createCsrfFetch({ url: TOKEN_URL, fetch: server.fetch });
    const clone = vi.spyOn(Request.prototype, 'clone');

    const response = await csrfFetch('http://localhost/a', {
      method: 'POST',
      body: 'data',
    });

    expect(response.status).toBe(200);
    expect(clone).toHaveBeenCalledTimes(1);
    expect(server.sent).toEqual([
      expect.objectContaining({ token: 't1', body: 'data' }),
      expect.objectContaining({ token: 't2', body: 'data' }),
    ]);

    // The new token is kept
    await csrfFetch('http://localhost/b', { method: 'POST' });

    expect(server.sent[2]).toEqual(expect.objectContaining({ token: 't2' }));
    expect(server.tokenRequests()).toBe(2);
  });

  test('gives the second 403, and does not try again', async () => {
    const server = fakeFetch({ status: () => 403 });
    const csrfFetch = createCsrfFetch({ url: TOKEN_URL, fetch: server.fetch });

    const response = await csrfFetch('http://localhost/a', { method: 'POST' });

    expect(response.status).toBe(403);
    expect(server.sent).toHaveLength(2);
    expect(server.tokenRequests()).toBe(2);
  });

  test.each([
    [
      'a problem from the app',
      Response.json({ detail: 'Not yours' }, { status: 403 }),
    ],
    ['a body that is not JSON', new Response('Forbidden', { status: 403 })],
    ['no body', new Response(null, { status: 403 })],
  ])('gives a 403 with %s, and does not try again', async (_, forbidden) => {
    const server = fakeFetch();
    server.fetch.mockImplementation(async (input) =>
      input === TOKEN_URL ? Response.json({ token: 't1' }) : forbidden,
    );
    const csrfFetch = createCsrfFetch({ url: TOKEN_URL, fetch: server.fetch });

    const response = await csrfFetch('http://localhost/a', { method: 'POST' });

    expect(response).toBe(forbidden);
    // Its body can still be read
    await expect(response.text()).resolves.toBeDefined();
    expect(server.fetch).toHaveBeenCalledTimes(2);
  });

  test('changes that get 403 at once get one new token', async () => {
    const server = fakeFetch({
      status: (token) => (token === 't1' ? 403 : 200),
    });
    const csrfFetch = createCsrfFetch({ url: TOKEN_URL, fetch: server.fetch });

    const responses = await Promise.all([
      csrfFetch('http://localhost/a', { method: 'POST' }),
      csrfFetch('http://localhost/b', { method: 'POST' }),
    ]);

    expect(responses.map((response) => response.status)).toEqual([200, 200]);
    expect(server.tokenRequests()).toBe(2);
    expect(server.sent.map(({ token }) => token)).toEqual([
      't1',
      't1',
      't2',
      't2',
    ]);
  });

  test('throws HttpError when the token URL fails, and tries again next time', async () => {
    const server = fakeFetch({
      tokens: [new Response(null, { status: 500 }), 't1'],
    });
    const csrfFetch = createCsrfFetch({ url: TOKEN_URL, fetch: server.fetch });

    const error = await csrfFetch('http://localhost/a', {
      method: 'POST',
    }).catch((reason: unknown) => reason);

    expect(error).toBeInstanceOf(HttpError);
    expect((error as HttpError).response.status).toBe(500);
    expect(server.sent).toEqual([]);

    await expect(
      csrfFetch('http://localhost/a', { method: 'POST' }),
    ).resolves.toMatchObject({ status: 200 });
    expect(server.sent).toEqual([expect.objectContaining({ token: 't1' })]);
  });

  test('throws when offline, and tries again next time', async () => {
    const offline = new TypeError('fetch failed');
    const server = fakeFetch({ tokens: [offline, 't1'] });
    const csrfFetch = createCsrfFetch({ url: TOKEN_URL, fetch: server.fetch });

    await expect(
      csrfFetch('http://localhost/a', { method: 'POST' }),
    ).rejects.toBe(offline);
    await expect(
      csrfFetch('http://localhost/a', { method: 'POST' }),
    ).resolves.toMatchObject({ status: 200 });
  });

  test.each([
    ['no token', {}],
    ['a token that is not a string', { token: 1 }],
    ['null', null],
  ])('throws when the token URL answers %s', async (_, body) => {
    const server = fakeFetch({ tokens: [Response.json(body)] });
    const csrfFetch = createCsrfFetch({ url: TOKEN_URL, fetch: server.fetch });

    await expect(
      csrfFetch('http://localhost/a', { method: 'POST' }),
    ).rejects.toThrow(`Could not get a CSRF token from ${TOKEN_URL}: no token`);
    expect(server.sent).toEqual([]);
  });

  test('uses the global fetch by default, when it is called', async () => {
    const csrfFetch = createCsrfFetch({ url: TOKEN_URL });
    const server = fakeFetch();
    vi.stubGlobal('fetch', server.fetch);
    try {
      await csrfFetch('http://localhost/a', { method: 'POST' });
    } finally {
      vi.unstubAllGlobals();
    }

    expect(server.sent).toEqual([expect.objectContaining({ token: 't1' })]);
  });
});

describe('createCsrfFetch({ token })', () => {
  test('sends the token it gives with each change', async () => {
    const server = fakeFetch();
    const token = vi
      .fn<() => string | Promise<string>>()
      .mockReturnValueOnce('m1')
      .mockResolvedValueOnce('m2');
    const csrfFetch = createCsrfFetch({ token, fetch: server.fetch });

    await csrfFetch.preloadToken();
    await csrfFetch('http://localhost/a');
    await csrfFetch('http://localhost/a', { method: 'POST' });
    await csrfFetch('http://localhost/a', { method: 'PATCH' });

    expect(server.sent.map((sent) => sent.token)).toEqual([null, 'm1', 'm2']);
    expect(token).toHaveBeenCalledTimes(2);
    expect(server.tokenRequests()).toBe(0);
  });

  test('takes the body stream before waiting for the token', async () => {
    const server = fakeFetch();
    const csrfFetch = createCsrfFetch({
      token: async () => 'm1',
      fetch: server.fetch,
    });
    const body = new Blob(['streamed']).stream();
    const init = { method: 'POST', body, duplex: 'half' } as const;

    const response = csrfFetch('http://localhost/a', init);
    const locked = body.locked;
    await response;

    expect(locked).toBe(true);
    expect(server.sent).toEqual([
      expect.objectContaining({ token: 'm1', body: 'streamed' }),
    ]);
  });

  test('gives a 403, since there is no other token', async () => {
    const server = fakeFetch({ status: () => 403 });
    const csrfFetch = createCsrfFetch({
      token: () => 'm1',
      fetch: server.fetch,
    });
    const request = new Request('http://localhost/a', {
      method: 'POST',
      headers: { 'X-CSRF-Token': 'old' },
      body: 'data',
    });
    const clone = vi.spyOn(Request.prototype, 'clone');

    const response = await csrfFetch(request);

    expect(response.status).toBe(403);
    expect(clone).not.toHaveBeenCalled();
    expect(server.sent).toEqual([
      expect.objectContaining({ token: 'm1', body: 'data' }),
    ]);
    expect(request.headers.get('X-CSRF-Token')).toBe('old');
  });
});

test('createCsrfFetch() works with csrf() and generateCsrfToken()', async () => {
  const app = createRouter();
  app.use(cookieParser());
  app.use(before({ csrf: true }));
  // Like in docs/csrf.md
  app.get('/csrf', (req, res) => {
    res.json({ token: generateCsrfToken(req, res, { replaceInvalid: true }) });
  });
  app.post('/change', (req, res) => {
    res.json({ changed: true });
  });
  const forbidden = vi.fn<RequestHandler>(() => {
    throw Forbidden('Not yours');
  });
  app.post('/forbidden', forbidden);
  app.use(after());
  app.use(errorHandler());

  // A browser: keeps the cookies
  const jar = new tough.CookieJar();
  const appFetch = createAppFetch(app);
  const browserFetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
    const request = new Request(input, init);
    const cookies = await jar.getCookieString(request.url);
    if (cookies) {
      request.headers.set('cookie', cookies);
    }
    const response = await appFetch(request);

    for (const cookie of response.headers.getSetCookie()) {
      await jar.setCookie(cookie, request.url);
    }
    return response;
  });

  const csrfFetch = createCsrfFetch({ url: TOKEN_URL, fetch: browserFetch });

  const first = await csrfFetch('http://localhost/change', { method: 'POST' });

  expect(first.status).toBe(200);
  await expect(first.json()).resolves.toEqual({ changed: true });

  // The cookie of the token is gone, so the token is no good
  await jar.removeAllCookies();
  const second = await csrfFetch('http://localhost/change', {
    method: 'POST',
  });

  expect(second.status).toBe(200);
  expect(
    browserFetch.mock.calls.filter(([input]) => input === TOKEN_URL),
  ).toHaveLength(2);

  // A cookie that is not ours, like after CSRF_SECRET is changed: the token
  // route replaces it
  const cookie = (await jar.getCookies(TOKEN_URL)).find(({ key }) =>
    key.includes('csrf'),
  )!;
  const [token] = decodeURIComponent(cookie.value).split('|');
  cookie.value = encodeURIComponent(`${token}|${'0'.repeat(64)}`);
  await jar.setCookie(cookie, TOKEN_URL);
  const third = await csrfFetch('http://localhost/change', {
    method: 'POST',
  });

  expect(third.status).toBe(200);

  // A 403 from the app is not sent again
  const fourth = await csrfFetch('http://localhost/forbidden', {
    method: 'POST',
  });

  expect(fourth.status).toBe(403);
  expect(getProblemMessage(await fourth.json())).toBe('Not yours');
  expect(forbidden).toHaveBeenCalledTimes(1);
  expect(
    browserFetch.mock.calls.filter(([input]) => input === TOKEN_URL),
  ).toHaveLength(3);
});

describe('getProblemMessage', () => {
  test.each([
    [
      'a reason that is a message',
      { reason: 'Bad code', detail: 'x' },
      'Bad code',
    ],
    [
      'the first validation message',
      {
        detail: 'Invalid Params',
        reason: { body: { email: ['Must be an email', 'Too long'] } },
      },
      'Must be an email',
    ],
    [
      'a validation message after an empty field',
      { reason: { query: {}, body: { name: [''], email: ['Required'] } } },
      'Required',
    ],
    ['the detail', { detail: 'Not found' }, 'Not found'],
    [
      'the detail when the reason has no message',
      { reason: { body: {} }, detail: 'Invalid Params' },
      'Invalid Params',
    ],
    ['the detail when the reason is empty', { reason: '', detail: 'D' }, 'D'],
    ['nothing for an empty detail', { detail: '' }, undefined],
    ['nothing for a detail that is not a string', { detail: 1 }, undefined],
    ['nothing for a reason that is a number', { reason: 1 }, undefined],
    [
      'the detail, not a string in a custom payload',
      { reason: { code: 'X' }, detail: 'Invalid Params' },
      'Invalid Params',
    ],
    [
      'a message in an array of other things',
      { reason: { body: { name: [1, null, 'Too short'] } } },
      'Too short',
    ],
    ['nothing for an empty object', {}, undefined],
    ['nothing for null', null, undefined],
    ['nothing for undefined', undefined, undefined],
    ['nothing for a string', 'Bad Gateway', undefined],
  ])('gives %s', (_, problem, expected) => {
    expect(getProblemMessage(problem)).toBe(expected);
  });
});

describe('passkeys', () => {
  /** A browser that answers with what it was asked. */
  function stubBrowser() {
    const answer = async ({ publicKey }: { publicKey: unknown }) => ({
      toJSON: () => ({ answerTo: publicKey }),
    });
    const credentials = { create: vi.fn(answer), get: vi.fn(answer) };
    const PublicKeyCredential = Object.assign(function () {}, {
      parseCreationOptionsFromJSON: (json: unknown) => ({ creation: json }),
      parseRequestOptionsFromJSON: (json: unknown) => ({ request: json }),
    });
    vi.stubGlobal('navigator', { credentials });
    vi.stubGlobal('PublicKeyCredential', PublicKeyCredential);
    return { credentials, PublicKeyCredential };
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  test('createPasskey() and getPasskey() take and give JSON', async () => {
    stubBrowser();
    const options = { challenge: 'x' };

    expect(await createPasskey(options as never)).toEqual({
      answerTo: { creation: options },
    });
    expect(await getPasskey(options as never)).toEqual({
      answerTo: { request: options },
    });
  });

  test('reject when the user says no', async () => {
    const { credentials } = stubBrowser();
    const error = new DOMException('no', 'NotAllowedError');
    credentials.create.mockRejectedValue(error);
    credentials.get.mockRejectedValue(error);

    await expect(createPasskey({} as never)).rejects.toBe(error);
    await expect(getPasskey({} as never)).rejects.toBe(error);
  });

  test('supportsPasskeys()', () => {
    expect(supportsPasskeys()).toBe(false);

    const { PublicKeyCredential } = stubBrowser();

    expect(supportsPasskeys()).toBe(true);

    vi.stubGlobal(
      'PublicKeyCredential',
      Object.assign({}, PublicKeyCredential),
    );

    expect(supportsPasskeys()).toBe(false);

    // Browsers that have passkeys, but not the JSON functions
    vi.stubGlobal(
      'PublicKeyCredential',
      Object.assign(function () {}, {
        parseCreationOptionsFromJSON: () => {},
      }),
    );

    expect(supportsPasskeys()).toBe(false);

    vi.stubGlobal('PublicKeyCredential', function () {});

    expect(supportsPasskeys()).toBe(false);
  });
});
