import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import * as http from 'node:http';
import * as net from 'node:net';

import * as Sentry from '@sentry/node';

import { sentryOptions, type SentryOptions } from '../index.js';
import {
  hideTemporaryTokens,
  redactQueryString,
  redactUrl,
  scrubBreadcrumb,
  scrubEvent,
  scrubStaticSpan,
  scrubStreamedSpan,
  scrubTransaction,
  type StaticSpan,
  type StreamedSpan,
  type TransactionEvent,
} from '../redact.js';

function makeTemporaryToken(secret: string) {
  return Buffer.from(
    JSON.stringify({ payload: { id: 'user-1' }, secret }),
  ).toString('base64url');
}

function sendRawGet(
  port: number,
  path: string,
  headers: Record<string, string> = {},
) {
  return new Promise<void>((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => {
      const headerLines = Object.entries({
        Host: `127.0.0.1:${port}`,
        Connection: 'close',
        ...headers,
      })
        .map(([name, value]) => `${name}: ${value}`)
        .join('\r\n');
      socket.write(`GET ${path} HTTP/1.1\r\n${headerLines}\r\n\r\n`);
    });
    socket.resume();
    socket.on('end', resolve);
    socket.on('error', reject);
  });
}

/**
 * Runs a real HTTP server and Sentry SDK with a fake transport, sends requests
 * with temporary tokens and OAuth query params, and returns every secret and
 * the serialized envelopes Sentry tried to send.
 */
async function captureWithLifecycle(traceLifecycle?: 'stream' | 'static') {
  const envelopes: string[] = [];
  const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});

  Sentry.init(
    await sentryOptions({
      dsn: 'https://public@sentry.example.com/1',
      tracesSampleRate: 1,
      profileSessionSampleRate: 0,
      ...(traceLifecycle ? { traceLifecycle } : {}),
      transport: (options) =>
        Sentry.createTransport(options, async (request) => {
          envelopes.push(
            typeof request.body === 'string'
              ? request.body
              : Buffer.from(request.body).toString('utf8'),
          );
          return { statusCode: 200 };
        }),
    }),
  );

  // Runtime secrets, so Sentry's source-line context cannot contain them.
  const pathToken = makeTemporaryToken(randomUUID());
  const refererToken = makeTemporaryToken(randomUUID());
  const nextToken = makeTemporaryToken(randomUUID());
  const fetchToken = makeTemporaryToken(randomUUID());
  const consoleToken = makeTemporaryToken(randomUUID());
  const oauthCode = `code-${randomUUID()}`;
  const oauthState = `state-${randomUUID()}`;
  const nextCode = `next-${randomUUID()}`;
  const refererCode = `ref-${randomUUID()}`;
  const fetchCode = `fetch-${randomUUID()}`;
  const errorTag = `err-${randomUUID()}`;

  const server = http.createServer(async (req, res) => {
    if (req.url?.startsWith('/auth/reset/')) {
      // oxlint-disable-next-line no-console -- verifies Sentry console breadcrumbs redact tokens
      console.log(`login link /auth/reset/${consoleToken}`);
      Sentry.captureException(new Error(errorTag));
    } else if (req.url === '/outbound') {
      const response = await fetch(
        `http://127.0.0.1:${port}/callback/${fetchToken}?code=${fetchCode}&keep=out`,
      );
      await response.text();
      Sentry.captureException(new Error(`after-${errorTag}`));
    }
    res.end('ok');
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as net.AddressInfo;

  try {
    const nextUrl = `/auth/google/callback?code=${nextCode}&t=${nextToken}`;
    await sendRawGet(
      port,
      `/auth/reset/${pathToken}?code=${oauthCode}&state=${oauthState}&next=${encodeURIComponent(nextUrl)}&keep=visible`,
      {
        Referer: `https://app.example.com/auth/magic-link/${refererToken}?code=${refererCode}&ref=keep`,
      },
    );
    await sendRawGet(port, '/outbound');
  } finally {
    server.close();
    await Sentry.flush(5000);
    await Sentry.close();
  }

  return {
    sent: envelopes.join('\n'),
    warnSpy,
    errorTag,
    secrets: [
      pathToken,
      refererToken,
      nextToken,
      fetchToken,
      consoleToken,
      oauthCode,
      oauthState,
      nextCode,
      refererCode,
      fetchCode,
    ],
  };
}

describe('Sentry end-to-end URL and token redaction', () => {
  test('hides tokens, OAuth query params and referer in error events, spans and breadcrumbs', async () => {
    const { sent, warnSpy, errorTag, secrets } = await captureWithLifecycle();

    expect(warnSpy).not.toHaveBeenCalled();
    // Both error events, console breadcrumbs and spans were sent, so a leak would show up here.
    expect(sent).toContain(errorTag);
    expect(sent).toContain(`after-${errorTag}`);
    expect(sent).toContain('"category":"console"');
    expect(sent).toContain('login link /auth/reset/[redacted]');
    expect(sent).toContain('auto.http.http_server');
    expect(sent).toContain('auto.http.node_fetch');
    expect(sent).toContain('/auth/reset/[redacted]');
    expect(sent).toContain('code=[redacted]');
    expect(sent).toContain('state=[redacted]');
    expect(sent).toContain('keep=visible');
    expect(sent).toContain('ref=keep');

    for (const secret of secrets) {
      expect(sent).not.toContain(secret);
    }
  });

  test('hides tokens, OAuth query params and referer with traceLifecycle static', async () => {
    const { sent, errorTag, secrets } = await captureWithLifecycle('static');

    expect(sent).toContain(errorTag);
    expect(sent).toContain(`after-${errorTag}`);
    expect(sent).toContain('"type":"transaction"');
    expect(sent).toContain('/auth/reset/[redacted]');
    expect(sent).toContain('code=[redacted]');
    expect(sent).toContain('keep=visible');

    for (const secret of secrets) {
      expect(sent).not.toContain(secret);
    }
  });
});

describe('sentryOptions hook composition', () => {
  test('scrubs before calling the app beforeSend and keeps its return value', async () => {
    const token = makeTemporaryToken('s1');
    const seenUrls: string[] = [];
    const options = await sentryOptions({
      beforeSend: (event) => {
        seenUrls.push(event.request?.url ?? '');
        return { ...event, tags: { kept: 'yes' } };
      },
    });

    const result = await options.beforeSend!(
      {
        type: undefined,
        request: { url: `https://example.com/auth/reset/${token}?code=abc` },
      },
      {},
    );

    expect(seenUrls).toEqual([
      'https://example.com/auth/reset/[redacted]?code=[redacted]',
    ]);
    expect(result?.tags).toEqual({ kept: 'yes' });
  });

  test('allows the app beforeSend to drop an event', async () => {
    const options = await sentryOptions({
      beforeSend: () => null,
    });

    const result = await options.beforeSend!({ type: undefined }, {});

    expect(result).toBeNull();
  });

  test('scrubs before calling the app beforeBreadcrumb and keeps its return value', async () => {
    const token = makeTemporaryToken('s2');
    const seenUrls: string[] = [];
    const options = await sentryOptions({
      beforeBreadcrumb: (breadcrumb) => {
        seenUrls.push(String(breadcrumb.data?.url ?? ''));
        return null;
      },
    });

    const result = options.beforeBreadcrumb!({
      data: { url: `https://example.com/auth/reset/${token}` },
    });

    expect(seenUrls).toEqual(['https://example.com/auth/reset/[redacted]']);
    expect(result).toBeNull();
  });

  test('scrubs before calling the app beforeSendSpan in stream mode', async () => {
    const token = makeTemporaryToken('s3');
    const seenNames: string[] = [];
    const options = await sentryOptions({
      beforeSendSpan: (span) => {
        seenNames.push(span.name);
        return { ...span, name: `${span.name} tagged` };
      },
    });

    const span: StreamedSpan = {
      trace_id: 't',
      span_id: 's',
      name: `GET /auth/reset/${token}`,
      start_timestamp: 0,
      status: 'ok',
      is_segment: true,
      attributes: { 'url.path': `/auth/reset/${token}` },
    };

    const result = options.beforeSendSpan!(span);

    expect(seenNames).toEqual(['GET /auth/reset/[redacted]']);
    expect(result.name).toBe('GET /auth/reset/[redacted] tagged');
    expect(result.attributes['url.path']).toBe('/auth/reset/[redacted]');
  });

  test('throws when a static beforeSendSpan is given for traceLifecycle stream', async () => {
    const staticHook = vi.fn((span: StaticSpan) => span);

    await expect(
      sentryOptions({
        beforeSendSpan: Sentry.withStaticSpan(staticHook),
      }),
    ).rejects.toThrow(
      'beforeSendSpan does not match traceLifecycle "stream": remove Sentry.withStaticSpan()',
    );
  });

  test('scrubs before calling app static beforeSendSpan and beforeSendTransaction', async () => {
    const token = makeTemporaryToken('s4');
    const seenSpanDescriptions: string[] = [];
    const seenTxNames: string[] = [];

    const options = await sentryOptions({
      traceLifecycle: 'static',
      beforeSendSpan: Sentry.withStaticSpan((span) => {
        seenSpanDescriptions.push(span.description ?? '');
        return { ...span, op: 'custom' };
      }),
      // oxlint-disable-next-line typescript/no-deprecated -- testing static lifecycle support
      beforeSendTransaction: (event) => {
        seenTxNames.push(event.transaction ?? '');
        return { ...event, tags: { tx: 'kept' } };
      },
    });

    const span: StaticSpan = {
      trace_id: 't',
      span_id: 's',
      start_timestamp: 0,
      status: 'ok',
      description: `GET /auth/reset/${token}`,
      data: { 'url.query': 'code=secret&keep=1' },
    };
    const staticSpanFn = options.beforeSendSpan as unknown as (
      input: StaticSpan,
    ) => StaticSpan;
    const spanResult = staticSpanFn(span);

    expect(seenSpanDescriptions).toEqual(['GET /auth/reset/[redacted]']);
    expect(spanResult.op).toBe('custom');
    expect(spanResult.data['url.query']).toBe('code=[redacted]&keep=1');

    // oxlint-disable-next-line typescript/no-deprecated -- testing static lifecycle support
    const txResult = await options.beforeSendTransaction!(
      {
        type: 'transaction',
        transaction: `GET /auth/reset/${token}`,
      },
      {},
    );

    expect(seenTxNames).toEqual(['GET /auth/reset/[redacted]']);
    expect(txResult?.tags).toEqual({ tx: 'kept' });
  });

  test('throws when a streamed beforeSendSpan is given for traceLifecycle static', async () => {
    const streamHook = vi.fn((span: StreamedSpan) => span);

    await expect(
      sentryOptions({
        traceLifecycle: 'static',
        beforeSendSpan: streamHook,
      }),
    ).rejects.toThrow(
      'beforeSendSpan does not match traceLifecycle "static": wrap it with Sentry.withStaticSpan()',
    );
  });

  test('does not set beforeSendTransaction in stream mode', async () => {
    const options: SentryOptions = await sentryOptions();

    // oxlint-disable-next-line typescript/no-deprecated -- verifying it is omitted in stream mode
    expect(options.beforeSendTransaction).toBeUndefined();
  });
});

describe('redact helpers', () => {
  test('hideTemporaryTokens replaces all temporary tokens and leaves other text alone', () => {
    const first = makeTemporaryToken('a');
    const second = makeTemporaryToken('b');

    expect(hideTemporaryTokens(`/a/${first}/b/${second}`)).toBe(
      '/a/[redacted]/b/[redacted]',
    );
    expect(hideTemporaryTokens('/cabins/varde')).toBe('/cabins/varde');
  });

  test('redactQueryString handles empty strings, leading ?, bare keys, encoded names and next', () => {
    const token = makeTemporaryToken('q');

    expect(redactQueryString('')).toBe('');
    expect(redactQueryString('?')).toBe('?');
    expect(redactQueryString('?code=secret&keep=1')).toBe(
      '?code=[redacted]&keep=1',
    );
    expect(redactQueryString(`${token}&%63ode=secret&CODE=upper`)).toBe(
      '[redacted]&%63ode=[redacted]&CODE=[redacted]',
    );
    expect(
      redactQueryString(
        `next=${encodeURIComponent('/cb?code=inner&keep=1')}&plain=ok`,
      ),
    ).toBe(`next=${encodeURIComponent('/cb?code=[redacted]&keep=1')}&plain=ok`);
    expect(redactQueryString('next=%2Fcabins')).toBe('next=%2Fcabins');
    expect(
      redactQueryString(
        `next=${encodeURIComponent(`/a?next=${encodeURIComponent('/b?code=deep')}`)}`,
      ),
    ).toBe(
      `next=${encodeURIComponent(`/a?next=${encodeURIComponent('/b?code=deep')}`)}`,
    );
    expect(redactQueryString('%ZZ=bad&next=%ZZ')).toBe('%ZZ=bad&next=%ZZ');
  });

  test('hides temporary tokens without splitting an ordinary search into params', () => {
    const token = makeTemporaryToken('search');
    const query = `?region=Troms%C3%B8&&${token}=1&tag=${token}&${token}&`;
    const split = vi.spyOn(String.prototype, 'split');

    const shown = redactQueryString(query);
    const calls = split.mock.calls.length;
    split.mockRestore();

    expect(shown).toBe(
      '?region=Troms%C3%B8&&[redacted]=1&tag=[redacted]&[redacted]&',
    );
    expect(calls).toBe(0);
  });

  test.each([
    'code',
    'STATE',
    'token',
    'access_token',
    'id_token',
    'refresh_token',
    'co%64e',
    'to\u212Aen', // The Kelvin sign lowercases to k.
  ])('redacts %s after an ordinary param', (name) => {
    expect(redactQueryString(`?page=2&${name}=secret`)).toBe(
      `?page=2&${name}=[redacted]`,
    );
  });

  test.each(['NEXT', 'n%65xt'])('redacts the URL in %s', (name) => {
    expect(redactQueryString(`${name}=%2Fcb%3Fcode%3Dsecret`)).toBe(
      `${name}=%2Fcb%3Fcode%3D%5Bredacted%5D`,
    );
  });

  test('redactUrl preserves hash fragments and redacts tokens in them', () => {
    const token = makeTemporaryToken('h');

    expect(redactUrl(`https://example.com/cb?code=secret#top`)).toBe(
      'https://example.com/cb?code=[redacted]#top',
    );
    expect(redactUrl(`https://example.com/cb?code=secret#${token}`)).toBe(
      'https://example.com/cb?code=[redacted]#[redacted]',
    );
    expect(redactUrl(`https://example.com/reset/${token}`)).toBe(
      'https://example.com/reset/[redacted]',
    );
  });

  test('scrubEvent handles query_string as tuples and objects, and headers', () => {
    const token = makeTemporaryToken('e');

    const withTuples = scrubEvent({
      request: {
        query_string: [
          ['code', 'secret'],
          ['next', `/cb?token=secret&t=${token}`],
          [token, 'v'],
          ['keep', token],
        ],
        headers: {
          Referer: `https://example.com/m/${token}?code=ref`,
          Location: `https://example.com/go?state=st`,
          'X-Custom': `token=${token}`,
        },
      },
    });

    expect(withTuples.request?.query_string).toEqual([
      ['code', '[redacted]'],
      ['next', '/cb?token=[redacted]&t=[redacted]'],
      ['[redacted]', 'v'],
      ['keep', '[redacted]'],
    ]);
    expect(withTuples.request?.headers).toEqual({
      Referer: 'https://example.com/m/[redacted]?code=[redacted]',
      Location: 'https://example.com/go?state=[redacted]',
      'X-Custom': 'token=[redacted]',
    });

    const withObject = scrubEvent({
      request: {
        query_string: {
          access_token: 'at',
          next: '/cb?code=nested',
          keep: 'ok',
        },
      },
    });

    expect(withObject.request?.query_string).toEqual({
      access_token: '[redacted]',
      next: '/cb?code=[redacted]',
      keep: 'ok',
    });
  });

  test('scrubBreadcrumb scrubs message, arguments and URL fields without mutating data', () => {
    const token = makeTemporaryToken('b');
    const originalArgs = Object.freeze([`link /auth/reset/${token}`, 42]);
    const originalData = Object.freeze({
      url: `https://example.com/auth/reset/${token}?code=c1`,
      from: `/magic/${token}`,
      to: '/cb?state=s1',
      'url.query': 'code=c2&keep=1',
      'url.fragment': token,
      arguments: originalArgs,
    });

    const crumb = scrubBreadcrumb({
      message: `Visited /auth/reset/${token}`,
      data: originalData,
    });

    expect(crumb).toEqual({
      message: 'Visited /auth/reset/[redacted]',
      data: {
        url: 'https://example.com/auth/reset/[redacted]?code=[redacted]',
        from: '/magic/[redacted]',
        to: '/cb?state=[redacted]',
        'url.query': 'code=[redacted]&keep=1',
        'url.fragment': '[redacted]',
        arguments: ['link /auth/reset/[redacted]', 42],
      },
    });
    expect(originalData.url).toContain(token);
    expect(originalArgs[0]).toContain(token);
    expect(scrubBreadcrumb({})).toEqual({});
  });

  test('scrubStreamedSpan reads only the values it needs to redact', () => {
    const readStatus = vi.fn(() => 200);
    const attributes = {
      'http.request.header.Referer': ['https://example.com/?code=secret'],
      get 'http.response.status_code'() {
        return readStatus();
      },
    };

    scrubStreamedSpan({
      trace_id: 't',
      span_id: 's',
      name: 'GET /cabins',
      start_timestamp: 0,
      status: 'ok',
      is_segment: true,
      attributes,
    });

    expect(readStatus).not.toHaveBeenCalled();
    expect(attributes).toEqual({
      'http.request.header.Referer': ['https://example.com/?code=[redacted]'],
      'http.response.status_code': 200,
    });
  });

  test('scrubStreamedSpan and scrubTransaction scrub all URL, query and header attributes', () => {
    const token = makeTemporaryToken('sp');

    const streamed = scrubStreamedSpan({
      trace_id: 't',
      span_id: 's',
      name: `GET /auth/reset/${token}`,
      start_timestamp: 0,
      status: 'ok',
      is_segment: true,
      attributes: {
        'url.full': `https://example.com/auth/reset/${token}?code=c1`,
        'url.path': `/auth/reset/${token}`,
        'url.query': 'state=s1&keep=1',
        'url.fragment': token,
        'http.route': `/auth/reset/${token}`,
        'http.request.header.referer': [
          `https://example.com/m/${token}?code=r1`,
          42,
        ],
        'http.response.header.location': `https://example.com/next?code=l1`,
        'http.request.header.x-token': token,
        'http.response.header.x-custom': [token],
        'http.response.status_code': 200,
        'url.nonstring': 123,
        'http.url': 99,
      },
    });

    expect(streamed.attributes).toEqual({
      'url.full': 'https://example.com/auth/reset/[redacted]?code=[redacted]',
      'url.path': '/auth/reset/[redacted]',
      'url.query': 'state=[redacted]&keep=1',
      'url.fragment': '[redacted]',
      'http.route': '/auth/reset/[redacted]',
      'http.request.header.referer': [
        'https://example.com/m/[redacted]?code=[redacted]',
        42,
      ],
      'http.response.header.location':
        'https://example.com/next?code=[redacted]',
      'http.request.header.x-token': '[redacted]',
      'http.response.header.x-custom': ['[redacted]'],
      'http.response.status_code': 200,
      'url.nonstring': 123,
      'http.url': 99,
    });

    const tx: TransactionEvent = {
      type: 'transaction',
      transaction: `GET /auth/reset/${token}`,
      contexts: {
        trace: {
          trace_id: 't',
          span_id: 's',
          data: {
            'url.full': `https://example.com/auth/reset/${token}?code=c2`,
          },
        },
      },
      spans: [
        {
          trace_id: 't',
          span_id: 's2',
          start_timestamp: 0,
          status: 'ok',
          description: `GET https://example.com/target/${token}`,
          data: {
            'url.query': 'refresh_token=rt',
          },
        },
      ],
    };

    scrubTransaction(tx);

    expect(tx.transaction).toBe('GET /auth/reset/[redacted]');
    expect(tx.contexts?.trace?.data?.['url.full']).toBe(
      'https://example.com/auth/reset/[redacted]?code=[redacted]',
    );
    expect(tx.spans?.[0]?.description).toBe(
      'GET https://example.com/target/[redacted]',
    );
    expect(tx.spans?.[0]?.data['url.query']).toBe('refresh_token=[redacted]');
    expect(
      scrubStaticSpan({
        trace_id: 't',
        span_id: 's3',
        start_timestamp: 0,
        status: 'ok',
        data: {},
      }).description,
    ).toBeUndefined();
  });
});
